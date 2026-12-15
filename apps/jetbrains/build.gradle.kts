import org.jetbrains.intellij.platform.gradle.IntelliJPlatformType
import org.jetbrains.intellij.platform.gradle.TestFrameworkType
import org.jetbrains.intellij.platform.gradle.tasks.VerifyPluginTask
import org.jetbrains.kotlin.gradle.dsl.JvmDefaultMode
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

plugins {
    id("java")
    // The newest Kotlin that still compiles language version 1.9 (see `kotlin` below): 2.4 needs 2.0 or later.
    id("org.jetbrains.kotlin.jvm") version "2.3.21"
    id("org.jetbrains.intellij.platform") version "2.19.0"
}

group = "dev.piwitests"
version = providers.gradleProperty("pluginVersion").get()

// The editor service every client ships, built by `npm run editor:build`: the language server, and beside it the
// launcher that opens a recording's browser, the reporter that prints a Playwright project's options, and the
// recorder's IDE bundle with its messages, and the Runs window's page (`runs-window/`), which the service's hub serves.
val editorDist = layout.projectDirectory.dir("../../packages/editor/dist")
val languageServer = editorDist.file("piwi-language-server.cjs")
val serverFiles = listOf(
    "piwi-language-server.cjs",
    "piwi-recorder-launcher.cjs",
    "piwi-use-reporter.cjs",
    "record-ide.js",
    "record-ide-messages.json",
).map { editorDist.file(it) }
val runsWindowPage = editorDist.dir("runs-window")

// The docs screenshots the onboarding script names for this editor (`"jetbrains": "<name>.png"`).
val onboardingImages = Regex("\"jetbrains\":\\s*\"([\\w.-]+\\.png)\"")
    .findAll(file("../../packages/editor/src/onboarding.json").readText())
    .map { it.groupValues[1] }
    .toList()

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

// Built with JDK 21, as bytecode for Java 17: the runtime of the oldest supported platform.
kotlin {
    jvmToolchain(21)
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
        // The oldest supported platform (2024.1) bundles Kotlin 1.9.
        apiVersion.set(KotlinVersion.KOTLIN_1_9)
        languageVersion.set(KotlinVersion.KOTLIN_1_9)
        // The platform's interfaces have default methods: a class implementing one needs no bridge to each of them,
        // which the Plugin Verifier would count as a use of every experimental or deprecated one.
        jvmDefault.set(JvmDefaultMode.NO_COMPATIBILITY)
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    intellijPlatform {
        create(providers.gradleProperty("platformType"), providers.gradleProperty("platformVersion"))
        bundledPlugin("JavaScript")
        testFramework(TestFrameworkType.Platform, providers.gradleProperty("platformTestFrameworkVersion").get())
    }
}

intellijPlatform {
    pluginConfiguration {
        version = providers.gradleProperty("pluginVersion")
        // The Marketplace's "What's new": the release's `ide` entries as HTML, which the publish workflow puts in
        // CHANGE_NOTES (`node scripts/ide-changelog.mjs --format html`). A build without it ships no change notes.
        changeNotes = providers.environmentVariable("CHANGE_NOTES")
        ideaVersion {
            sinceBuild = providers.gradleProperty("pluginSinceBuild")
            untilBuild = provider { null }
        }
    }
    signing {
        certificateChain = providers.environmentVariable("CERTIFICATE_CHAIN")
        privateKey = providers.environmentVariable("PRIVATE_KEY")
        password = providers.environmentVariable("PRIVATE_KEY_PASSWORD")
    }
    publishing {
        token = providers.environmentVariable("PUBLISH_TOKEN")
    }
    // `verifyIdes` lists `<type code>:<version>` pairs, comma-separated; each IDE is a large download. The Marketplace
    // refuses an upload that uses an internal API.
    pluginVerification {
        failureLevel = listOf(
            VerifyPluginTask.FailureLevel.COMPATIBILITY_PROBLEMS,
            VerifyPluginTask.FailureLevel.INTERNAL_API_USAGES,
            VerifyPluginTask.FailureLevel.INVALID_PLUGIN,
        )
        ides {
            providers.gradleProperty("verifyIdes").get().split(",").map { it.trim() }.filter { it.isNotEmpty() }.forEach {
                val (type, ideVersion) = it.split(":")
                create(IntelliJPlatformType.fromCode(type), ideVersion)
            }
        }
    }
    // The index Settings search reads, built by running the IDE headless: on for a release (`searchableOptions=true`, set
    // for every Gradle run of the publish workflow), off for the checks.
    buildSearchableOptions = providers.gradleProperty("searchableOptions").map { it.toBoolean() }.orElse(false)
    // Kotlin sources and no GUI forms: nothing for the bytecode instrumenter to add.
    instrumentCode = false
}

tasks {
    withType<JavaCompile> {
        options.release.set(17)
    }
    withType<org.jetbrains.kotlin.gradle.tasks.KotlinJvmCompile> {
        compilerOptions.jvmTarget.set(JvmTarget.JVM_17)
    }
    // The plugin's `server/` holds the editor service's files; a build (buildPlugin, runIde, verifyPlugin) fails
    // without one of them. The tests start the language server from the editor's `dist/` and need none of the others.
    prepareSandbox {
        val files = serverFiles.map { it.asFile } + runsWindowPage.file("index.html").asFile
        doFirst {
            val missing = files.filterNot { it.isFile }
            if (missing.isNotEmpty()) {
                throw GradleException(
                    "The editor service is not built: ${missing.joinToString { it.name }} missing from " +
                        "${missing.first().parentFile}. Run `npm run editor:build -w packages/editor` from the repository root.",
                )
            }
        }
        from(serverFiles) {
            into(pluginName.map { "$it/server" })
        }
        from(runsWindowPage) {
            into(pluginName.map { "$it/server/runs-window" })
        }
    }
    // The docs screenshots the Get Started tab shows, as the onboarding script names them.
    processResources {
        // An empty include would take every screenshot.
        if (onboardingImages.isNotEmpty()) {
            from("../docs/public/screenshots") {
                include(onboardingImages)
                into("onboarding")
            }
        }
    }
    test {
        systemProperty("piwi.editor.server", languageServer.asFile.absolutePath)
        // Files of the editor service the tests read: a change to one runs them again, past the build cache.
        inputs.file("../../packages/editor/src/connect-failures.json").withPathSensitivity(PathSensitivity.RELATIVE)
        inputs.file("../../packages/editor/src/onboarding.json").withPathSensitivity(PathSensitivity.RELATIVE)
        inputs.file("../../packages/editor/src/settings.json").withPathSensitivity(PathSensitivity.RELATIVE)
        inputs.file("../../packages/editor/src/words.json").withPathSensitivity(PathSensitivity.RELATIVE)
        inputs.dir("../../packages/editor/tests/golden").withPathSensitivity(PathSensitivity.RELATIVE)
        inputs.file("../../packages/editor/src/protocol.ts").withPathSensitivity(PathSensitivity.RELATIVE)
        inputs.file(languageServer).optional().withPathSensitivity(PathSensitivity.RELATIVE)
    }
    // WebStorm 2024.1's Swagger plugin declares a test service whose class ships with its own tests only.
    prepareTestSandbox {
        disabledPlugins.add("com.intellij.swagger")
    }
}
