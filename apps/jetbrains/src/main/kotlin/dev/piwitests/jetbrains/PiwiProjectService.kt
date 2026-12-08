package dev.piwitests.jetbrains

import com.intellij.codeInsight.daemon.DaemonCodeAnalyzer
import com.intellij.credentialStore.generateServiceName
import com.intellij.execution.process.ProcessEvent
import com.intellij.execution.process.ProcessHandler
import com.intellij.execution.process.ProcessListener
import com.intellij.ide.BrowserUtil
import com.intellij.ide.impl.isTrusted
import com.intellij.ide.trustedProjects.TrustedProjectsListener
import com.intellij.ide.passwordSafe.PasswordSafe
import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.components.StoragePathMacros
import com.intellij.openapi.components.service
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.options.SearchableConfigurable
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.project.BaseProjectDirectories.Companion.getBaseDirectories
import com.intellij.openapi.project.Project
import com.intellij.openapi.project.ProjectManager
import com.intellij.openapi.project.guessProjectDir
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.openapi.util.Computable
import com.intellij.openapi.util.Condition
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VfsUtilCore
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.openapi.vfs.newvfs.BulkFileListener
import com.intellij.openapi.vfs.newvfs.events.VFileCopyEvent
import com.intellij.openapi.vfs.newvfs.events.VFileCreateEvent
import com.intellij.openapi.vfs.newvfs.events.VFileDeleteEvent
import com.intellij.openapi.vfs.newvfs.events.VFileEvent
import com.intellij.openapi.vfs.newvfs.events.VFileMoveEvent
import com.intellij.openapi.vfs.newvfs.events.VFilePropertyChangeEvent
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.openapi.wm.impl.status.widget.StatusBarWidgetsManager
import com.intellij.platform.lsp.api.LspServerManager
import com.intellij.platform.lsp.api.LspServerState
import com.intellij.psi.PsiManager
import com.intellij.util.concurrency.AppExecutorUtil
import com.intellij.xdebugger.XDebuggerManager
import com.intellij.xdebugger.breakpoints.SuspendPolicy
import com.intellij.xdebugger.breakpoints.XLineBreakpoint
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * The file a `file:` URI of the editor service names (`file:///C:/Users/Jean%20Dupont/a.spec.ts`), read by
 * `Glue.pathOfUri`; null for another URI or a file the IDE does not find. A service URI is not a VFS URL, which escapes nothing: never
 * `VirtualFileManager.findFileByUrl` on one.
 */
internal fun fileOfUri(uri: String?): VirtualFile? =
    Glue.pathOfUri(uri)?.let { runCatching { LocalFileSystem.getInstance().findFileByNioFile(it) }.getOrNull() }

/**
 * The instance and project this project reports to, when the environment and `.env` name
 * none: **Settings → Tools → Piwi**, kept in `.idea/piwi.xml`. The key is not here but in the
 * password safe, per instance.
 */
@Service(Service.Level.PROJECT)
@State(name = "PiwiSettings", storages = [Storage("piwi.xml")])
class PiwiSettings : PersistentStateComponent<PiwiSettings.State> {
    data class State(var serverUrl: String = "", var project: String = "")

    private var state = State()

    override fun getState(): State = state

    override fun loadState(state: State) {
        this.state = state
    }
}

/**
 * What this machine keeps for the project, in `.idea/workspace.xml`, never in a file the
 * team shares: the desktop app chosen with Connect, its project, and whether it was offered;
 * a recording's choices: the Playwright project, the start page, and the last page
 * expression typed that was not among those offered; how the failures tool window groups
 * the failures (`file`, `cluster`, `owner` or `flat`); the baseline chosen with **Compare with…** for each Playwright
 * config folder (`Glue.encodeBaseline`; the ladder is no entry); the environment chosen with **Choose environment…** for
 * each Playwright config folder, with its instance and project (`Glue.encodeEnvironment`; none is no entry); the runs'
 * MCP server's port; and the options the
 * settings registry scopes to a project (`project`): the severity of a failure's diagnostic
 * (`Glue.FAILURE_SEVERITIES`) and whether the runs are served to agents.
 */
@Service(Service.Level.PROJECT)
@State(name = "PiwiLocalSettings", storages = [Storage(StoragePathMacros.WORKSPACE_FILE)])
class PiwiLocalSettings : PersistentStateComponent<PiwiLocalSettings.State> {
    data class State(
        var desktop: Boolean = false,
        var desktopProject: String = "",
        var desktopOffered: Boolean = false,
        var recordProject: String = "",
        var recordStartUrl: String = "",
        var recordPage: String = "",
        var failuresGrouping: String = "file",
        var baselines: MutableMap<String, String> = mutableMapOf(),
        var environments: MutableMap<String, String> = mutableMapOf(),
        var failureSeverity: String = "error",
        var serveRunsToAgents: Boolean = true,
        var agentsPort: Int = 0,
    )

    private var state = State()

    override fun getState(): State = state

    override fun loadState(state: State) {
        this.state = state
    }
}

/**
 * Each person's own options, the settings registry's `user` scope: one value in every project of the IDE, as VS Code
 * keeps them in the user settings, in the IDE's options folder (`options/piwi.xml`), never in a project's files. When a
 * run started from the IDE says what it changed and for whose runs, which failures turn the status item red, whether
 * the runs Piwi starts pause at the IDE's breakpoints, run headed, hold their failures from their start
 * (`Glue.HOLD_FAILURES_CHOICES`) and run in the IDE's Playwright runner; the lines above the code
 * (`Glue.CODE_LENS_CHOICES`), the coverage marks, the brittle locators' warnings, the failing tests' tint and the CI
 * positions; and how the agent signs in to Piwi's MCP server.
 */
@Service(Service.Level.APP)
@State(name = "PiwiUserSettings", storages = [Storage("piwi.xml")])
class PiwiUserSettings : PersistentStateComponent<PiwiUserSettings.State> {
    data class State(
        var runNotifications: String = "failures",
        var runNotificationsScope: String = "mineAndCi",
        var statusBarAlert: String = "new",
        var breakpoints: String = "debug",
        var runHeaded: Boolean = false,
        var runHoldFailures: String = "auto",
        var playwrightRunner: Boolean = false,
        var codeLens: String = "all",
        var coverageMarks: Boolean = true,
        var locatorWarnings: Boolean = true,
        var failingTestTint: Boolean = true,
        var ciPositions: Boolean = true,
        var runningLines: String = "all",
        var mcpAuthorization: String = "key",
    )

    private var state = State()

    /** Whether the IDE's settings were read once: a later read (Settings Sync, Import Settings) changes what is shown. */
    private var loaded = false

    override fun getState(): State = state

    override fun loadState(state: State) {
        val before = this.state.copy()
        this.state = state
        if (loaded) ApplicationManager.getApplication().invokeLater { changed(before) }
        loaded = true
    }

    companion object {
        fun state(): State = ApplicationManager.getApplication().getService(PiwiUserSettings::class.java).state

        /**
         * Hand again and draw again, in every open project, what changed of these options since `before`; `handedIn`, a
         * project that hands its credentials itself.
         */
        fun changed(before: State, handedIn: Project? = null) {
            val now = state().copy()
            for (project in ProjectManager.getInstance().openProjects) {
                if (project.isDisposed) continue
                project.getServiceIfCreated(PiwiProjectService::class.java)?.userSettingsChanged(before, now, hand = project != handedIn)
            }
        }

        /** The options the editor service is handed with the credentials. */
        fun handed(state: State): List<Any> = listOf(state.codeLens, state.locatorWarnings, state.statusBarAlert, state.mcpAuthorization, state.runningLines)
    }
}

/**
 * The plugin's state for one project: the connection it hands the editor
 * service, and the service's last answers on the run, which the status bar
 * and the failures tool window render. The service pushes each answer when it
 * changes (`piwi/statusChanged`, `piwi/runStatusChanged`, `piwi/failuresChanged`):
 * they are kept as they come, and read whole only when the plugin starts and
 * when it asks the service for something new (Read the instance and the configs again,
 * the credentials).
 */
@Service(Service.Level.PROJECT)
class PiwiProjectService(private val project: Project) : Disposable {
    @Volatile var status: StatusResult? = null
        private set

    @Volatile var runs: RunStatusResult? = null
        private set

    @Volatile var failures: List<WorkspaceFailure> = emptyList()
        private set

    /** The last `piwi/failures` answer: the failures, with the run they belong to and the runs laid over it. */
    @Volatile var failuresResult: FailuresResult? = null
        private set

    /** The test tree (`piwi/testItems`), once the Tests tab asked for it; null before. */
    @Volatile var testItems: TestItemsResult? = null
        private set

    /** Whether the Tests tab asked for the test tree: the runs' changes then read it again. */
    @Volatile private var testsWanted = false

    /** What the published results of the test tree stand for (`Glue.testsResultsKey`): a change reads the tree again. */
    @Volatile private var testsResultsKey: String? = null

    /** Whether a read of the test tree runs, and whether another was asked for meanwhile. */
    private val testsReading = AtomicBoolean()
    private val testsReadAgain = AtomicBoolean()

    /** Whether a click on the status bar item is reading the latest run again. */
    @Volatile var refreshing = false
        private set

    /** Whether the service was disposed: with its project, or with the plugin unloaded while the project stays open. */
    @Volatile private var disposed = false

    /** What ends the work queued for later: this service disposed, or its project. */
    internal val gone = Condition<Any?> { disposed || project.isDisposed }

    /** Why the editor service could not start (`Glue.nodeProblem`); null once it starts. */
    @Volatile var startProblem: String? = null
        private set

    /** Whether the editor service ran and stopped, and none started since: the tool window offers to start it again. */
    @Volatile var serviceStopped = false
        private set

    /** The editor service's latest process: one that ends after another started says nothing of the running one. */
    @Volatile private var latestProcess: ProcessHandler? = null

    /** Whether the project's wait for trust was said already. */
    private val trustAsked = AtomicBoolean()

    private val listeners = CopyOnWriteArrayList<() -> Unit>()

    /** Guards the answers and how many of each the service pushed: a read started before a push keeps the pushed one. */
    private val lock = Any()
    private var statusPushes = 0L
    private var runsPushes = 0L
    private var failuresPushes = 0L
    private var testItemsPushes = 0L

    /** Whether a whole read runs, and whether another was asked for meanwhile: it follows once the first ends. */
    private val reading = AtomicBoolean()

    /** Whether a read of the status, the runs and the failures (`refreshStatus`) is under way. */
    internal val readingStatus: Boolean get() = reading.get()
    private val readAgain = AtomicBoolean()

    /** The listeners' call: once on the event thread for the changes made meanwhile. */
    private val changeQueued = Glue.QueuedOnce(STALE_CHANGE_MILLIS)

    /** How the listeners' call goes to the event thread, expiring with the service; a test replaces it. */
    @Volatile internal var queueOnEventThread: (Runnable) -> Unit = { ApplicationManager.getApplication().invokeLater(it, gone) }

    /** The runs the open files were last drawn with (`Glue.redraw`); on the event thread. */
    private var drawn: RunStatusResult? = null

    /** When the files were last drawn again for the tests of a run in progress, and whether a draw waits for its turn. */
    private var testsDrawnAt = 0L
    private val drawQueued = AtomicBoolean()

    /** The URLs of the open files whose tests show a result in the gutter: a run in progress draws only them again. */
    private val filesWithTests: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /** `piwi/fileSummary` by file, for one state of its text: the gutter and Code Vision share one request per pass. */
    private val summaries = Glue.SummaryCache(SUMMARY_TTL_MILLIS, MAX_SUMMARIES)

    /** Counts the changes the service pushed: a summary asked for before the latest one is asked for again. */
    private val pushed = AtomicLong()

    /** Whether a search for Playwright configs is due, after a config was created, removed or renamed. */
    private val searchQueued = AtomicBoolean()

    /** The project's Playwright configs; null until the first search ends. */
    @Volatile private var playwright: Glue.PlaywrightSearch? = null

    /** The addresses whose pages may open this project's files, as [readKnownAddresses] read them last. */
    @Volatile private var addresses: ProjectAddresses = ProjectAddresses.NONE

    /** Called on the event thread after each refresh of the status. */
    fun onChange(parent: Disposable, listener: () -> Unit) {
        listeners += listener
        com.intellij.openapi.util.Disposer.register(parent) { listeners -= listener }
    }

    /**
     * Call `listener` on the event thread as `onChange` does, also while a modal dialog shows, such as the settings page
     * that registers it: it only reads what changed.
     */
    fun onChangeInDialogs(parent: Disposable, listener: () -> Unit) {
        dialogListeners += listener
        com.intellij.openapi.util.Disposer.register(parent) { dialogListeners -= listener }
    }

    private val dialogListeners = CopyOnWriteArrayList<() -> Unit>()
    private val dialogChangeQueued = Glue.QueuedOnce(STALE_CHANGE_MILLIS)

    /**
     * Whether the project is trusted. In a project opened in safe mode Piwi starts no editor service, runs no command
     * and reads no `.env`: each of them runs what the repository says.
     */
    fun trusted(): Boolean = project.isTrusted()

    /**
     * Once the project is trusted, tell the listeners, so the status bar item, the tool window and the settings page
     * stop waiting, start the editor service for the open files, and offer the first-run notification.
     */
    fun watchTrust() {
        ApplicationManager.getApplication().messageBus.connect(this).subscribe(
            TrustedProjectsListener.TOPIC,
            object : TrustedProjectsListener {
                override fun onProjectTrusted(project: Project) {
                    if (project != this@PiwiProjectService.project) return
                    changed()
                    ApplicationManager.getApplication().executeOnPooledThread {
                        if (gone.value(null)) return@executeOnPooledThread
                        restartServer()
                        val found = playwright ?: return@executeOnPooledThread
                        readKnownAddresses()
                        openGetStartedOnce(found)
                    }
                }
            },
        )
    }

    /** Say once that the editor service starts once the project is trusted. */
    fun waitForTrust() {
        if (!trustAsked.compareAndSet(false, true)) return
        PiwiNotifier.create(PiwiNotice.PROBLEM, Glue.UNTRUSTED).notify(project)
    }

    /** Whether a Playwright config sits in the project; false until the search started with the project ends. */
    fun hasPlaywrightConfig(): Boolean = playwright?.configDirs.orEmpty().isNotEmpty()

    /** The directories holding a Playwright config: where a run's file paths start. */
    fun playwrightConfigDirs(): List<Path> = playwright?.configDirs.orEmpty()

    /** The folders searched for Playwright configs: the editor service's workspace. */
    fun searchRoots(): List<Path> = playwright?.roots.orEmpty()

    /**
     * Search the project's folders for Playwright configs, on the calling thread, and keep the answer:
     * the project folder (above `.idea` in Rider), the folder the IDE guesses and its base directories.
     */
    fun searchPlaywright(): Glue.PlaywrightSearch {
        val folders = ApplicationManager.getApplication().runReadAction(Computable {
            buildList {
                project.basePath?.let { add(Glue.projectFolder(it)) }
                project.guessProjectDir()?.takeIf { it.isInLocalFileSystem }?.let { add(it.path) }
                project.getBaseDirectories().filter { it.isInLocalFileSystem }.mapTo(this) { it.path }
            }
        })
        val home = System.getProperty("user.home")?.let { runCatching { Path.of(it) }.getOrNull() }
        return Glue.findPlaywright(folders.mapNotNull { runCatching { Path.of(it) }.getOrNull() }, home).also { playwright = it }
    }

    /**
     * Search for Playwright configs off the event thread; when the answer changes, show or hide the
     * tool window and the status bar item, start the editor service on the folders found, or
     * restart it there, and open the Get Started tab once ([openGetStartedOnce]).
     */
    fun findPlaywright() {
        ApplicationManager.getApplication().executeOnPooledThread {
            if (gone.value(null)) return@executeOnPooledThread
            val before = playwright
            val found = searchPlaywright()
            readKnownAddresses()
            if (found == before) return@executeOnPooledThread
            // Once the tool windows are registered.
            val tools = ToolWindowManager.getInstance(project)
            tools.invokeLater {
                if (gone.value(null)) return@invokeLater
                tools.getToolWindow(PiwiFailuresToolWindowFactory.ID)?.isAvailable = found.configDirs.isNotEmpty()
                project.service<StatusBarWidgetsManager>().updateWidget(PiwiStatusBarWidgetFactory::class.java)
                project.service<StatusBarWidgetsManager>().updateWidget(PiwiEnvironmentWidgetFactory::class.java)
            }
            restartServer(runningOnly = found.configDirs.isEmpty())
            openGetStartedOnce(found)
            noteDotnetPlaywright(found)
        }
    }

    /**
     * Once per project, on a pooled thread: a trusted project with no Playwright config whose MSBuild project, in the
     * folders the configs are searched, references Playwright for .NET hears that Piwi reads Playwright Test suites in
     * JavaScript and TypeScript (`Glue.DOTNET_PLAYWRIGHT_NOTE`). One search at a time reads the flag and sets it.
     */
    fun noteDotnetPlaywright(found: Glue.PlaywrightSearch) {
        if (found.configDirs.isNotEmpty() || !trusted()) return
        val properties = com.intellij.ide.util.PropertiesComponent.getInstance(project)
        synchronized(dotnetNoteLock) {
            if (properties.getBoolean(DOTNET_PLAYWRIGHT_NOTED)) return
            val home = System.getProperty("user.home")?.let { runCatching { Path.of(it) }.getOrNull() }
            if (!Glue.holdsDotnetPlaywright(Glue.searchedFolders(found.roots, home)) || gone.value(null)) return
            properties.setValue(DOTNET_PLAYWRIGHT_NOTED, true)
        }
        PiwiNotifier.create(PiwiNotice.OFFER, Glue.DOTNET_PLAYWRIGHT_NOTE)
            .addAction(NotificationAction.createSimple("Learn more") { BrowserUtil.browse(Glue.DOTNET_PLAYWRIGHT_DOCS_URL) })
            .notify(project)
    }

    private val dotnetNoteLock = Any()

    /**
     * Once per installation, the first time a trusted project holds a Playwright config (`Glue.showsGetStarted`): the
     * Get Started tab, unfocused, which takes the IDE's first-run turn (`Glue.FIRST_RUN`).
     */
    fun openGetStartedOnce(
        found: Glue.PlaywrightSearch,
        queue: Glue.FirstRunQueue = Glue.FIRST_RUN,
        later: (Runnable) -> Unit = { ToolWindowManager.getInstance(project).invokeLater(it) },
    ) {
        val properties = com.intellij.ide.util.PropertiesComponent.getInstance()
        if (!Glue.showsGetStarted(properties.getBoolean(PiwiGetStarted.SHOWN), trusted(), found.configDirs)) return
        if (!queue.take()) return
        // Once the tool windows are registered and the Piwi one made available; a tab that could not open is not shown.
        later {
            if (gone.value(null) || properties.getBoolean(PiwiGetStarted.SHOWN)) return@later
            if (project.service<PiwiGetStarted>().open(focus = false)) properties.setValue(PiwiGetStarted.SHOWN, true)
        }
    }

    /**
     * Restart the editor service, from its action, a balloon or the tool window, said in the log, then [restartServer].
     * With none running and no test file open, the IDE has nothing to start it for: a balloon says to open one.
     */
    fun restartService() {
        val log = project.service<PiwiLog>()
        val open = FileEditorManager.getInstance(project).openFiles.any { PiwiLspServerSupportProvider.isSupported(it) }
        if (!serverStarted() && !open) {
            log.write(Glue.SERVICE_NEEDS_A_FILE)
            PiwiNotifier.create(PiwiNotice.PROBLEM, Glue.SERVICE_NEEDS_A_FILE, NotificationType.INFORMATION).notify(project)
            return
        }
        log.write("Restarting the editor service.")
        ApplicationManager.getApplication().executeOnPooledThread { restartServer() }
    }

    /** Start the editor service again, or, unless `runningOnly`, start it for the open files when it does not run. */
    fun restartServer(runningOnly: Boolean = false) {
        val manager = LspServerManager.getInstance(project)
        when {
            manager.getServersForProvider(PiwiLspServerSupportProvider::class.java).isNotEmpty() ->
                manager.stopAndRestartIfNeeded(PiwiLspServerSupportProvider::class.java)
            !runningOnly -> manager.startServersIfNeeded(PiwiLspServerSupportProvider::class.java)
        }
    }

    /** When an editor service that failed to start was started again. */
    private val serverRestarts = CopyOnWriteArrayList<Long>()

    /**
     * Start the editor service again, two seconds later, when its process, started now, ends while starting and none
     * other runs: the IDE stops a service whose start failed. A few times only (`Glue.restartsService`), and never while
     * Node.js is the problem.
     */
    fun watchServer(process: ProcessHandler) {
        val startedAt = System.currentTimeMillis()
        latestProcess = process
        serviceStopped = false
        changed()
        val watching = Disposer.newDisposable(this, "Piwi editor service process")
        process.addProcessListener(
            object : ProcessListener {
                override fun processTerminated(event: ProcessEvent) {
                    Disposer.dispose(watching)
                    if (gone.value(null)) return
                    project.getServiceIfCreated(PiwiLog::class.java)?.write("The editor service stopped (exit code ${event.exitCode}).")
                    if (latestProcess === process) stopped()
                    if (startProblem != null) return
                    if (!Glue.restartsService(startedAt, System.currentTimeMillis(), serverRestarts)) return
                    AppExecutorUtil.getAppScheduledExecutorService().schedule(::restartIfStopped, 2, TimeUnit.SECONDS)
                }
            },
            watching,
        )
    }

    /**
     * The latest service's process ended: until another starts, the tool window says it stopped and offers to start it,
     * and nothing it answered is shown. Its answers are dropped here, not read again from a service that is gone.
     */
    private fun stopped() {
        synchronized(lock) {
            serviceStopped = true
            status = null
            runs = null
            failuresResult = null
            failures = emptyList()
            testItems = null
            statusPushes++
            runsPushes++
            failuresPushes++
            testItemsPushes++
        }
        changed()
    }

    /** Start the editor service again unless another one starts or runs. */
    private fun restartIfStopped() {
        if (gone.value(null)) return
        val servers = LspServerManager.getInstance(project).getServersForProvider(PiwiLspServerSupportProvider::class.java)
        if (servers.any { it.state == LspServerState.Initializing || it.state == LspServerState.Running }) return
        val now = System.currentTimeMillis()
        serverRestarts.removeIf { now - it >= Glue.SERVICE_RESTART_PERIOD_MILLIS }
        serverRestarts.add(now)
        restartServer()
    }

    /**
     * Keep why the service could not start, or that it started (null), and say a new reason once, with the Node.js
     * settings one click away.
     */
    fun startFailed(problem: String?) {
        val before = startProblem
        startProblem = problem
        if (problem == before) return
        changed()
        if (problem == null) return
        PiwiNotifier.create(PiwiNotice.PROBLEM, problem, NotificationType.WARNING)
            .addAction(NotificationAction.createSimpleExpiring("Open the Node.js settings") { openNodeSettings() })
            .notify(project)
    }

    /** The id of the Node.js settings page, which **Node.js settings…** opens. */
    val nodeSettingsId get() = NODE_SETTINGS_ID

    /** The Node.js settings, then the service started again with the interpreter chosen there. */
    fun openNodeSettings() {
        ShowSettingsUtil.getInstance().showSettingsDialog(
            project,
            { (it as? SearchableConfigurable)?.id == NODE_SETTINGS_ID },
            null,
        )
        ApplicationManager.getApplication().executeOnPooledThread { restartServer() }
    }

    /**
     * Search for Playwright configs again a second after one is created, removed, renamed or moved, or a folder that may
     * hold one (a branch checked out): a project gains or loses the tool window, the status bar item and the service
     * without **Read the instance and the configs again**.
     */
    fun watchConfigs() {
        project.messageBus.connect(this).subscribe(
            VirtualFileManager.VFS_CHANGES,
            object : BulkFileListener {
                override fun after(events: List<VFileEvent>) {
                    if (events.none { touchesConfig(it) } || !searchQueued.compareAndSet(false, true)) return
                    AppExecutorUtil.getAppScheduledExecutorService().schedule(
                        {
                            searchQueued.set(false)
                            if (!gone.value(null)) findPlaywright()
                        },
                        1,
                        TimeUnit.SECONDS,
                    )
                }
            },
        )
    }

    /**
     * Whether a change may add or remove a Playwright config: a config's own, or one of a folder where configs are
     * searched, which the IDE reports without the files in it.
     */
    private fun touchesConfig(event: VFileEvent): Boolean {
        val roots = searchRoots()
        fun changed(path: String?, directory: Boolean) =
            if (directory) Glue.mayHoldConfigs(path, roots) else Glue.isPlaywrightConfig(path)
        return when (event) {
            is VFilePropertyChangeEvent -> event.propertyName == VirtualFile.PROP_NAME && (event.file.parent?.path).let { parent ->
                changed("$parent/${event.oldValue}", event.file.isDirectory) || changed("$parent/${event.newValue}", event.file.isDirectory)
            }
            is VFileMoveEvent -> changed(event.oldPath, event.file.isDirectory) || changed(event.newPath, event.file.isDirectory)
            is VFileCreateEvent -> changed(event.path, event.isDirectory)
            is VFileDeleteEvent -> changed(event.path, event.file.isDirectory)
            is VFileCopyEvent -> changed(event.path, event.file.isDirectory)
            else -> false
        }
    }

    fun settings(): PiwiSettings.State = project.getService(PiwiSettings::class.java).state

    fun local(): PiwiLocalSettings.State = project.getService(PiwiLocalSettings::class.java).state

    fun user(): PiwiUserSettings.State = PiwiUserSettings.state()

    /**
     * What a change of the person's own options changes in this project, `PiwiUserSettings.changed` telling every open
     * one: the credentials handed to a service that runs (`hand`), never starting one, then the files drawn again, and
     * the runs going on.
     */
    fun userSettingsChanged(before: PiwiUserSettings.State, now: PiwiUserSettings.State, hand: Boolean = true) {
        if (hand && PiwiUserSettings.handed(now) != PiwiUserSettings.handed(before) && server() != null) sendCredentials()
        ApplicationManager.getApplication().invokeLater({
            if (now.failingTestTint != before.failingTestTint) testsShownAgain()
            if (now.codeLens != before.codeLens) lensesShownAgain()
            if (now.ciPositions != before.ciPositions) project.getServiceIfCreated(PiwiCiRuns::class.java)?.positionsSwitched()
            if (now.coverageMarks != before.coverageMarks) project.getServiceIfCreated(PiwiCoverageMarks::class.java)?.shownAgain()
        }, gone)
        if (now.breakpoints != before.breakpoints) project.getServiceIfCreated(PiwiRunSessions::class.java)?.breakpointsChanged()
    }

    /**
     * The IDE's enabled line breakpoints in JavaScript or TypeScript files under a Playwright config's folder, which a
     * run started from Piwi pauses at; none when **Settings → Tools → Piwi** turns them off. Reads the breakpoints in a
     * read action: call it off the event thread.
     */
    fun breakpoints(): List<Glue.RunBreakpoint> {
        if (Glue.breakpointsMode(user().breakpoints) == "never") return emptyList()
        val roots = status?.contexts.orEmpty().mapNotNull { it.root }
        if (roots.isEmpty()) return emptyList()
        val found = ApplicationManager.getApplication().runReadAction(
            Computable {
                XDebuggerManager.getInstance(project).breakpointManager.allBreakpoints.mapNotNull { breakpoint ->
                    val line = breakpoint as? XLineBreakpoint<*> ?: return@mapNotNull null
                    val url = line.fileUrl
                    // A breakpoint that does not suspend, a logging one, never stops the test.
                    if (!line.isEnabled || line.suspendPolicy == SuspendPolicy.NONE || !url.startsWith("file://")) {
                        null
                    } else {
                        Glue.BreakpointAt(VfsUtilCore.urlToPath(url), line.line, line)
                    }
                }
            },
        )
        return Glue.runBreakpoints(found, roots)
    }

    /**
     * The connection saved in the IDE: this project's instance and project, that instance's key,
     * and whether this machine reads the desktop app first.
     */
    fun credentials(): EditorCredentials {
        forgetSharedKey()
        val settings = settings()
        val local = local()
        val user = user()
        val url = settings.serverUrl.ifBlank { null }
        return EditorCredentials(
            serverUrl = url,
            project = settings.project.ifBlank { null },
            apiKey = url?.let { PasswordSafe.instance.getPassword(credentialAttributes(it)) },
            desktop = local.desktop,
            desktopProject = local.desktopProject.ifBlank { null },
            baselines = local.baselines.mapNotNull { (root, text) -> Glue.decodeBaseline(text)?.let { root to it } }.toMap(),
            environments = local.environments.mapNotNull { (root, text) -> Glue.decodeEnvironment(text)?.let { root to it } }.toMap(),
            failureSeverity = local.failureSeverity.takeIf { it in Glue.FAILURE_SEVERITIES },
            codeLens = user.codeLens.takeIf { it in Glue.CODE_LENS_CHOICES },
            locatorWarnings = user.locatorWarnings,
            mcpAuthorization = user.mcpAuthorization.takeIf { it in Glue.MCP_AUTHORIZATIONS },
            statusBarAlert = user.statusBarAlert.takeIf { it in Glue.STATUS_BAR_ALERTS },
            runningLines = user.runningLines.takeIf { it in Glue.RUNNING_LINES_CHOICES },
        )
    }

    /**
     * What the service's MCP server for agents takes as the service starts: whether it serves
     * (`serveRunsToAgents`), the port it listened at last, and the token this project keeps in the password safe,
     * a new one the first time, so an agent's configuration copied once still connects after a restart. Reads the
     * password safe: never on the event thread.
     */
    fun agentsOptions(): Map<String, Any?> {
        val local = local()
        return mapOf("enabled" to local.serveRunsToAgents, "port" to local.agentsPort.takeIf { it > 0 }, "token" to agentsToken())
    }

    /** Where the password safe keeps this project's token for the runs' MCP server. */
    private fun agentsTokenAttributes() =
        PiwiCredentials.attributes(generateServiceName("Piwi", Glue.agentsTokenEntry(project.locationHash)))

    private fun agentsToken(): String {
        val attributes = agentsTokenAttributes()
        PasswordSafe.instance.getPassword(attributes)?.takeIf(Glue::isAgentsToken)?.let { return it }
        val token = Glue.newAgentsToken()
        PasswordSafe.instance.setPassword(attributes, token)
        return token
    }

    /**
     * Turn the service's MCP server for agents on or off as `serveRunsToAgents` says (`piwi/agents`), with a new token
     * when `newToken` (Reset the runs' MCP server token), keeping the port it listens at and its token for the next
     * start; null when no service runs. Waits on the service: never on the event thread.
     */
    fun agentsChanged(newToken: Boolean = false): AgentsResult? {
        val answer = server()?.agents(AgentsParams(local().serveRunsToAgents, newToken.takeIf { it }))?.orNull()
        agentsHeard(answer)
        // Served or not, the token kept for the next start is a new one.
        if (newToken && answer?.token == null) PasswordSafe.instance.setPassword(agentsTokenAttributes(), Glue.newAgentsToken())
        return answer
    }

    /**
     * What the service says of its MCP server for agents, asked or not (`piwi/agentsChanged`): its port and its token
     * kept for the next start (a new token when the kept port was taken, or reset). Writes the password safe on a
     * pooled thread.
     */
    fun agentsHeard(answer: AgentsResult?) {
        answer?.url?.let(Glue::portOf)?.let { local().agentsPort = it }
        val token = answer?.token?.takeIf(Glue::isAgentsToken) ?: return
        ApplicationManager.getApplication().executeOnPooledThread {
            val attributes = agentsTokenAttributes()
            if (PasswordSafe.instance.getPassword(attributes) != token) PasswordSafe.instance.setPassword(attributes, token)
        }
    }

    /**
     * Compare the context at `root` with `choice` (**Compare with…**): kept in `PiwiLocalSettings` and sent to the
     * service (`piwi/setBaseline`), which reads it at once and says so in `piwi/runStatusChanged`. Sends over the
     * network: never on the event thread.
     */
    fun setBaseline(root: String, choice: BaselineChoice) {
        val baselines = local().baselines
        val kept = Glue.encodeBaseline(choice)
        if (kept == null) baselines.remove(root) else baselines[root] = kept
        server()?.setBaseline(SetBaselineParams(root, choice))
    }

    /**
     * Run the tests of the context at `root` for the environment `id`, or none (**Choose environment…**): sent to the
     * service (`piwi/setEnvironment`), which says so in `piwi/statusChanged` and answers the choice the context holds,
     * kept in `PiwiLocalSettings` with its instance and project. Waits on the service: never on the event thread.
     */
    fun setEnvironment(root: String, id: Int?) {
        val answer = server()?.setEnvironment(SetEnvironmentParams(root, id))?.orNull() ?: return
        val environments = local().environments
        val kept = answer.kept?.let(Glue::encodeEnvironment)
        if (kept == null) environments.remove(root) else environments[root] = kept
    }

    /** Whether the password safe holds a key for the instance. */
    fun hasApiKey(serverUrl: String): Boolean =
        serverUrl.isNotBlank() && !PasswordSafe.instance.getPassword(credentialAttributes(serverUrl)).isNullOrEmpty()

    /** What saving the connection does to the key of its instance. */
    sealed interface KeyChange {
        object Keep : KeyChange

        data class Set(val key: String) : KeyChange

        object Remove : KeyChange
    }

    /** The key the password safe holds for the instance; reads the password safe: never on the event thread. */
    fun apiKey(serverUrl: String): String? =
        serverUrl.takeIf { it.isNotBlank() }?.let { PasswordSafe.instance.getPassword(credentialAttributes(it)) }?.ifEmpty { null }

    /**
     * Save the Connect panel: the instance and project, the change to that instance's key, whether the desktop app is
     * read first while it runs and its project, then hand them to the service.
     */
    fun saveConnection(serverUrl: String, projectName: String, key: KeyChange, desktop: Boolean, desktopProject: String) {
        val url = Glue.normalizeServerUrl(serverUrl) ?: serverUrl.trim()
        val settings = settings()
        settings.serverUrl = url
        settings.project = projectName.trim()
        if (url.isNotBlank()) {
            when (key) {
                is KeyChange.Set -> PasswordSafe.instance.setPassword(credentialAttributes(url), key.key.trim())
                KeyChange.Remove -> PasswordSafe.instance.setPassword(credentialAttributes(url), null)
                KeyChange.Keep -> Unit
            }
        }
        val local = local()
        local.desktop = desktop
        local.desktopProject = desktopProject.trim()
        if (desktop) local.desktopOffered = true
        sendCredentials()
    }

    /**
     * Save the instance and project, and hand them to the service; a null key forgets the
     * instance's key. The instance is read rather than the desktop app from then on.
     */
    fun saveCredentials(serverUrl: String, projectName: String, apiKey: String?) {
        val url = Glue.normalizeServerUrl(serverUrl) ?: serverUrl.trim()
        val settings = settings()
        settings.serverUrl = url
        settings.project = projectName.trim()
        if (url.isNotBlank()) PasswordSafe.instance.setPassword(credentialAttributes(url), apiKey?.trim()?.ifBlank { null })
        local().desktop = false
        sendCredentials()
    }

    /**
     * Read the desktop app first while it runs, on `projectName`, or with none on the project
     * linked there to the folder. The saved instance stays, for when the app does not run.
     */
    fun useDesktop(projectName: String?) {
        val local = local()
        local.desktop = true
        local.desktopProject = projectName?.trim().orEmpty()
        local.desktopOffered = true
        sendCredentials()
    }

    /** Read the instance the environment, the `.env` or the settings name again, rather than the desktop app. */
    fun useInstance() {
        local().desktop = false
        sendCredentials()
    }

    /** Forget this project's instance and project, that instance's key, and the choice of the desktop app. */
    fun disconnect() {
        val settings = settings()
        if (settings.serverUrl.isNotBlank()) PasswordSafe.instance.setPassword(credentialAttributes(settings.serverUrl), null)
        settings.serverUrl = ""
        settings.project = ""
        local().desktop = false
        local().desktopProject = ""
        sendCredentials()
    }

    /**
     * The desktop app running on this machine, as the service's `piwi/desktop` answers it; read
     * here from its discovery file while the service has not started (it starts with the first
     * file opened). Blocks on the network: never on the event thread.
     */
    fun desktop(): DesktopResult {
        server()?.desktop()?.awaitCancellably(TIMEOUT_SECONDS * 1000)?.let { return it }
        val discovery = readDesktopDiscovery() ?: return DesktopResult()
        val projects = runCatching { PiwiInstance.projects(discovery.url, discovery.token) }.getOrDefault(emptyList())
            .map { ProjectRef(it.id, it.name) }
        val linked = Glue.linkedDesktopProject(discovery.links, playwrightConfigDirs().firstOrNull())
        return DesktopResult(discovery.url, projects, projects.firstOrNull { it.id == linked })
    }

    /** The desktop app's address while it runs, from the service's status or its discovery file; reads the disk. */
    fun desktopUrl(): String? = status?.desktopUrl ?: readDesktopDiscovery()?.url

    private fun readDesktopDiscovery(): Glue.DesktopDiscovery? {
        val file = Glue.desktopConfigPath(System.getenv(), System.getProperty("user.home")) ?: return null
        return Glue.parseDesktopDiscovery(runCatching { Files.readString(file) }.getOrNull())
    }

    /** The addresses whose pages may open this project's files, as read last (`PiwiOpenHandler`): nothing from the disk. */
    fun knownAddresses(): ProjectAddresses = addresses

    /**
     * Read the addresses whose pages may open this project's files, and keep them: the desktop app's, from the status
     * and its discovery file, for every open project; this project's instance from its settings, the status's
     * contexts and, in a trusted project, `PIWI_DASHBOARD_URL` in the `.env` of each Playwright config folder. Reads
     * the disk, on the calling thread: once the configs are found, with each status, and when the settings are saved.
     */
    fun readKnownAddresses(): ProjectAddresses {
        val status = status
        val everywhere = listOf(status?.desktopUrl, readDesktopDiscovery()?.url)
        val own = buildList {
            add(settings().serverUrl)
            for (context in status?.contexts.orEmpty()) {
                add(context.serverUrl)
                add(context.instance?.serverUrl)
            }
            if (trusted()) {
                for (dir in playwrightConfigDirs()) {
                    val dotEnv = dir.resolve(".env")
                    if (Files.isRegularFile(dotEnv)) add(OpenOrigins.dashboardUrlFromDotEnv(runCatching { Files.readString(dotEnv) }.getOrNull()))
                }
            }
        }
        return ProjectAddresses(everywhere, own).also { addresses = it }
    }

    /** [readKnownAddresses] on a pooled thread. */
    private fun refreshKnownAddresses() {
        ApplicationManager.getApplication().executeOnPooledThread { if (!gone.value(null)) readKnownAddresses() }
    }

    /**
     * Hand the connection to the running service (`piwi/setCredentials`), which reads everything again with it and
     * pushes what changed; without a service, start it for the open files.
     */
    fun sendCredentials() {
        ApplicationManager.getApplication().executeOnPooledThread {
            readKnownAddresses()
            val manager = LspServerManager.getInstance(project)
            val lsp = manager.getServersForProvider(PiwiLspServerSupportProvider::class.java)
            if (lsp.isEmpty()) {
                manager.startServersIfNeeded(PiwiLspServerSupportProvider::class.java)
            } else {
                val credentials = credentials()
                lsp.forEach { it.piwiServer()?.setCredentials(credentials) }
            }
            refreshStatus()
        }
    }

    /** Whether the editor service started, without asking it anything. */
    fun serverStarted(): Boolean =
        LspServerManager.getInstance(project).getServersForProvider(PiwiLspServerSupportProvider::class.java).isNotEmpty()

    /** The running editor service, if any. */
    fun server(): PiwiLanguageServer? =
        LspServerManager.getInstance(project).getServersForProvider(PiwiLspServerSupportProvider::class.java)
            .firstOrNull()?.piwiServer()

    /**
     * Read the latest run and its failures again, and none of the indexes (`piwi/refreshRun`), then the status, on a
     * pooled thread: the status bar item's click and **Refresh the latest run**. `refreshing` is set
     * meanwhile, and the listeners are told as it is.
     */
    fun refreshRun() {
        if (refreshing) return
        refreshing = true
        changed()
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                server()?.refreshRun()?.orNull()
            } finally {
                refreshing = false
            }
            refreshStatus()
        }
    }

    /**
     * The status `piwi/statusChanged` carries: the connection of each context, and the desktop app. The open files'
     * coverage is asked again, from the service as it is now connected, and the test tree is read when the Tests tab
     * asked for it and holds none: the service started, or started again, since.
     */
    fun statusChanged(result: StatusResult) {
        synchronized(lock) {
            status = result
            statusPushes++
        }
        changed()
        refreshKnownAddresses()
        offerDesktop(result)
        project.getServiceIfCreated(PiwiCoverageMarks::class.java)?.askOpen()
        if (testsWanted && testItems == null) readTestItems()
    }

    /** A file's coverage changed (`piwi/coverageChanged`): its Code Vision lines are asked again. On any thread. */
    fun coverageChanged(file: VirtualFile) {
        pushed.incrementAndGet()
        ApplicationManager.getApplication().invokeLater({
            ApplicationManager.getApplication().runReadAction {
                PsiManager.getInstance(project).findFile(file)?.let { DaemonCodeAnalyzer.getInstance(project).restart(it) }
            }
        }, gone)
    }

    /** The runs `piwi/runStatusChanged` carries: the latest run of each context, and the run in progress. */
    fun runStatusChanged(result: RunStatusResult) {
        synchronized(lock) {
            runs = result
            runsPushes++
        }
        testsResultsChanged(result)
        changed()
    }

    /** The test tree `piwi/testItemsChanged` carries, which a listing changed. */
    fun testItemsChanged(result: TestItemsResult) {
        synchronized(lock) {
            testItems = result
            testItemsPushes++
        }
        changed()
    }

    /** The runs changed: the test tree is read again when its results stand for other runs, once the Tests tab asked. */
    private fun testsResultsChanged(result: RunStatusResult?) {
        val key = Glue.testsResultsKey(result)
        if (key == testsResultsKey) return
        testsResultsKey = key
        if (testsWanted) readTestItems()
    }

    /**
     * Read the test tree, on a pooled thread, then tell the listeners: the Tests tab asks for it as it is first shown,
     * which starts the service's listing, and the runs' changes ask again. A read asked for while one runs follows it.
     */
    fun readTestItems() {
        testsWanted = true
        testsReadAgain.set(true)
        if (!testsReading.compareAndSet(false, true)) return
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                while (testsReadAgain.getAndSet(false) && !gone.value(null)) {
                    val pushes = synchronized(lock) { testItemsPushes }
                    val read = server()?.testItems(TestItemsParams())?.orNull()
                    synchronized(lock) { if (read != null && testItemsPushes == pushes) testItems = read }
                    changed()
                }
            } finally {
                testsReading.set(false)
            }
            if (testsReadAgain.get()) readTestItems()
        }
    }

    /** Read the test tree again once the Tests tab asked for it: **Read the instance and the configs again**. */
    fun refreshTestItems() {
        if (testsWanted) readTestItems()
    }

    /** The failures `piwi/failuresChanged` carries, such as a line an edit moved. */
    fun failuresChanged(result: FailuresResult) {
        synchronized(lock) {
            failuresResult = result
            failures = result.items.orEmpty()
            failuresPushes++
        }
        changed()
    }

    /**
     * Read the failures grouped as the tool window groups them now, which the service keeps for what it pushes after,
     * then tell the listeners. The answer is taken as a push is, where it comes among them.
     */
    fun regroup() {
        ApplicationManager.getApplication().executeOnPooledThread {
            server()?.failures(FailuresParams(local().failuresGrouping))?.thenAccept { read ->
                if (read != null && !gone.value(null)) failuresChanged(read)
            }
        }
    }

    /**
     * Read the status, the latest run and its failures again, on a pooled thread, then tell the listeners. A read asked
     * for while one runs follows it, once.
     */
    fun refreshStatus() {
        readAgain.set(true)
        if (!reading.compareAndSet(false, true)) return
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                while (readAgain.getAndSet(false) && !gone.value(null)) read()
            } finally {
                reading.set(false)
            }
            // Asked for between the last check and the end of the loop.
            if (readAgain.get()) refreshStatus()
        }
    }

    private fun read() {
        val server = server()
        val pushes = synchronized(lock) { Triple(statusPushes, runsPushes, failuresPushes) }
        val readStatus = server?.status()?.orNull()
        val readRuns = server?.runStatus()?.orNull()
        val readFailures = server?.failures(FailuresParams(local().failuresGrouping))?.orNull()
        synchronized(lock) {
            if (statusPushes == pushes.first) status = readStatus
            if (runsPushes == pushes.second) runs = readRuns
            if (failuresPushes == pushes.third) {
                failuresResult = readFailures
                failures = readFailures?.items.orEmpty()
            }
        }
        readKnownAddresses()
        testsResultsChanged(runs)
        changed()
        offerDesktop(status)
    }

    /**
     * Tell the listeners on the event thread, once for every change made until then, and draw the open files again as
     * far as the runs they show changed ([draw]).
     */
    private fun changed() {
        pushed.incrementAndGet()
        val now = System.currentTimeMillis()
        if (dialogListeners.isNotEmpty() && dialogChangeQueued.take(now)) queueDialogChange(now)
        if (changeQueued.take(now)) queueChange(now)
    }

    /**
     * Queue the listeners' call taken at `at`; when `again`, queue it once more if it has not run `STALE_CHANGE_MILLIS`
     * later, so each change queues at most two calls, of which one runs.
     */
    private fun queueChange(at: Long, again: Boolean = true) {
        queueOnEventThread(Runnable {
            if (!changeQueued.run(at)) return@Runnable
            listeners.forEach { it() }
            draw()
        })
        if (again) requeueIfWaiting(changeQueued, at) { queueChange(it, again = false) }
    }

    /** Queue the dialog listeners' call taken at `at`, as [queueChange] does, in any modality. */
    private fun queueDialogChange(at: Long, again: Boolean = true) {
        ApplicationManager.getApplication().invokeLater({
            if (!dialogChangeQueued.run(at)) return@invokeLater
            dialogListeners.forEach { it() }
        }, com.intellij.openapi.application.ModalityState.any(), gone)
        if (again) requeueIfWaiting(dialogChangeQueued, at) { queueDialogChange(it, again = false) }
    }

    /** `queued.staleMillis` from now, queue the call `queued` took at `at` again (`queue`) if it is still waiting. */
    private fun requeueIfWaiting(queued: Glue.QueuedOnce, at: Long, queue: (Long) -> Unit) {
        AppExecutorUtil.getAppScheduledExecutorService().schedule(
            {
                val now = System.currentTimeMillis()
                if (!gone.value(null) && queued.requeue(at, now)) queue(now)
            },
            queued.staleMillis,
            TimeUnit.MILLISECONDS,
        )
    }

    /**
     * Draw the open files again as far as the runs they show changed (`Glue.redraw`): at once for another run, at most
     * every [LIVE_TESTS_DRAW_MILLIS] for the tests a run in progress begins and ends. On the event thread.
     */
    private fun draw() {
        val shown = runs
        val redraw = Glue.redraw(drawn, shown)
        if (redraw == Glue.Redraw.TESTS) {
            val wait = testsDrawnAt + LIVE_TESTS_DRAW_MILLIS - System.currentTimeMillis()
            if (wait > 0) {
                if (drawQueued.compareAndSet(false, true)) {
                    AppExecutorUtil.getAppScheduledExecutorService().schedule(
                        {
                            drawQueued.set(false)
                            ApplicationManager.getApplication().invokeLater({ draw() }, gone)
                        },
                        wait,
                        TimeUnit.MILLISECONDS,
                    )
                }
                return
            }
            testsDrawnAt = System.currentTimeMillis()
        }
        // A spec whose tests showed no result yet shows those its runs tell of (`runTests`), and one they leave clears.
        val named = Glue.runTestFiles(drawn) + Glue.runTestFiles(shown)
        drawn = shown
        drawAgain(redraw, named)
    }

    /**
     * Draw the open files Piwi reads again, or only those whose tests show a result and those `named`: their gutter,
     * their backgrounds and Code Vision. Other files, and other languages, keep their highlighting.
     */
    private fun drawAgain(kind: Glue.Redraw, named: Set<java.nio.file.Path> = emptySet()) {
        if (kind == Glue.Redraw.NONE) return
        val open = FileEditorManager.getInstance(project).openFiles.filter { PiwiLspServerSupportProvider.isSupported(it) }
        filesWithTests.retainAll(open.mapTo(HashSet()) { it.url })
        val files = if (kind == Glue.Redraw.ALL) {
            open
        } else {
            open.filter { it.url in filesWithTests || runCatching { it.toNioPath() }.getOrNull() in named }
        }
        if (files.isEmpty()) return
        val analyzer = DaemonCodeAnalyzer.getInstance(project)
        ApplicationManager.getApplication().runReadAction {
            val psi = PsiManager.getInstance(project)
            for (file in files) psi.findFile(file)?.let { analyzer.restart(it) }
        }
    }

    /** The files that show their tests' results drawn again, as a choice of how they show changed. On the event thread. */
    fun testsShownAgain() = drawAgain(Glue.Redraw.TESTS)

    /**
     * Every open file's summary asked again and drawn, as the choice of the lines above the code changed: after the
     * credentials that carry it, which the service reads first. On the event thread.
     */
    fun lensesShownAgain() {
        pushed.incrementAndGet()
        drawAgain(Glue.Redraw.ALL)
    }

    /** Whether a file shows its tests' results in the gutter, as `PiwiTestAnnotator` last drew it. */
    fun showsTests(file: VirtualFile, shows: Boolean) {
        if (shows) filesWithTests += file.url else filesWithTests -= file.url
    }

    /** The answers of `piwi/recordPlace` by file, document stamp and line, the latest [RECORD_PLACES_KEPT]. */
    private val recordPlaces = java.util.Collections.synchronizedMap(
        object : LinkedHashMap<Triple<String, Long, Int>, RecordPlaceResult>(16, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Triple<String, Long, Int>, RecordPlaceResult>) =
                size > RECORD_PLACES_KEPT
        },
    )

    /**
     * What Record here writes at a line of a file (`piwi/recordPlace`), asked off the event thread and kept by the
     * document's stamp; on the event thread, only an answer kept. Null when the service gives none in time.
     */
    fun recordPlace(file: VirtualFile, stamp: Long, line: Int): RecordPlaceResult? {
        val uri = runCatching { file.toNioPath().toUri().toString() }.getOrNull() ?: return null
        val key = Triple(uri, stamp, line)
        recordPlaces[key]?.let { return it }
        if (ApplicationManager.getApplication().isDispatchThread) return null
        val answer = server()?.recordPlace(RecordPlaceParams(uri, line))?.awaitCancellably(RECORD_PLACE_MILLIS) ?: return null
        recordPlaces[key] = answer
        return answer
    }

    /**
     * `piwi/fileSummary` for `file` when its text is at `stamp` (its document's modification stamp): asked once, for the
     * gutter and Code Vision of one highlighting pass, and asked again once the text or anything the service pushes
     * changed, or after [SUMMARY_TTL_MILLIS]. Null while the service does not run, and for a file that is not on disk.
     */
    fun fileSummary(file: VirtualFile, stamp: Long): CompletableFuture<FileSummary?>? {
        val ask = summaryOf ?: server()?.let { server -> { uri: String -> server.fileSummary(UriParams(uri)) } } ?: return null
        val uri = runCatching { file.toNioPath().toUri().toString() }.getOrNull() ?: return null
        // Read before the request: a change pushed while it is sent makes the next pass ask again.
        return summaries.get(uri, stamp, pushed.get(), System.currentTimeMillis()) { ask(uri) }
    }

    /**
     * What answers `piwi/fileSummary` for a file's URI in the service's place, as `PiwiPluginTest` does; null asks the
     * service. The summaries kept from the one before go as it changes.
     */
    @Volatile internal var summaryOf: ((String) -> CompletableFuture<FileSummary?>)? = null
        set(value) {
            field = value
            summaries.clear()
        }

    /**
     * Once per project, when the first-run queue gives it the turn: when the desktop app runs while another instance is
     * in use, offer to read the project from the app. The other instance stays saved, one Connect away.
     */
    @Synchronized
    private fun offerDesktop(status: StatusResult?) {
        val local = local()
        if (status?.desktopUrl == null || local.desktopOffered) return
        val contexts = status.contexts.orEmpty()
        val current = contexts.firstOrNull { it.connected } ?: contexts.firstOrNull() ?: return
        if (current.source == "desktop" || current.serverUrl == null || !Glue.FIRST_RUN.take()) return
        local.desktopOffered = true
        PiwiNotifier.create(
            PiwiNotice.OFFER,
            "The Piwi desktop app runs on this machine. Read this project from it rather than ${current.serverUrl}? " +
                "Connect switches back.",
        )
            .addAction(NotificationAction.createSimpleExpiring("Use the desktop app") { PiwiConnectFlow.useDesktop(project) })
            .notify(project)
    }

    override fun dispose() {
        disposed = true
        listeners.clear()
        summaries.clear()
        filesWithTests.clear()
    }

    private fun credentialAttributes(serverUrl: String) =
        PiwiCredentials.attributes(generateServiceName("Piwi", Glue.apiKeyEntry(serverUrl)))

    /**
     * Deletes the key shared by every instance, once: a project naming another
     * instance would send it there. Connect again to save a key per instance.
     */
    private fun forgetSharedKey() {
        val properties = com.intellij.ide.util.PropertiesComponent.getInstance()
        if (properties.getBoolean(SHARED_KEY_FORGOTTEN)) return
        properties.setValue(SHARED_KEY_FORGOTTEN, true)
        PasswordSafe.instance.setPassword(PiwiCredentials.attributes(generateServiceName("Piwi", "apiKey")), null)
    }

    companion object {
        const val TIMEOUT_SECONDS = 20L

        /** How long Alt+Enter's list waits for where Record here writes: the service reads the open document alone. */
        private const val RECORD_PLACE_MILLIS = 300L

        /** The answers of where Record here writes kept: a few files' worth of caret lines. */
        private const val RECORD_PLACES_KEPT = 64
        private const val SHARED_KEY_FORGOTTEN = "piwi.sharedKeyForgotten"

        /** Set in the project once it heard `Glue.DOTNET_PLAYWRIGHT_NOTE`. */
        const val DOTNET_PLAYWRIGHT_NOTED = "piwi.dotnetPlaywrightNoted"

        /** How long a file's summary answers for the same text: the indexes the service reads again push nothing. */
        const val SUMMARY_TTL_MILLIS = 5_000L

        /** How often, at most, the files are drawn again for the tests a run in progress begins and ends. */
        const val LIVE_TESTS_DRAW_MILLIS = 1_000L

        /**
         * How long a queued call to the listeners may wait before it is queued once more, and before a change queues
         * another.
         */
        const val STALE_CHANGE_MILLIS = 1_000L

        private const val MAX_SUMMARIES = 64

        /** The id of **Settings → Languages & Frameworks → Node.js**. */
        private const val NODE_SETTINGS_ID = "settings.nodejs"
    }
}

/**
 * Searches the project for Playwright configs once it is open, off the event thread, then whenever one comes or goes,
 * and starts Piwi once the project is trusted.
 */
class PiwiStartupActivity : ProjectActivity {
    override suspend fun execute(project: Project) {
        val service = project.service<PiwiProjectService>()
        service.findPlaywright()
        service.watchConfigs()
        service.watchTrust()
        project.service<PiwiCoverageMarks>().start()
    }
}

/** The log of the plugin's requests to the editor service, in idea.log under `#dev.piwitests.jetbrains`. */
private val REQUESTS_LOG = com.intellij.openapi.diagnostic.Logger.getInstance("#dev.piwitests.jetbrains")

/** When a failed request was last logged as a warning: the failures that follow within a minute are logged at debug. */
@Volatile private var lastRequestWarning = 0L

/**
 * The answer of a service request, or null when it failed or took too long. A task with progress stops waiting at its
 * Cancel button.
 */
fun <T> CompletableFuture<T>.orNull(): T? = awaitCancellably(TimeUnit.SECONDS.toMillis(PiwiProjectService.TIMEOUT_SECONDS))

/**
 * The answer of a service request, or null when it failed or took longer than `timeoutMillis`.
 * The wait ends as soon as the platform cancels the caller: a read action gives way to a write
 * action, such as typing, and a task with progress stops at its Cancel button.
 */
fun <T> CompletableFuture<T>.awaitCancellably(timeoutMillis: Long): T? {
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis)
    while (true) {
        ProgressManager.checkCanceled()
        try {
            return get(10, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            if (System.nanoTime() >= deadline) {
                REQUESTS_LOG.debug("A request to the Piwi editor service took longer than $timeoutMillis ms")
                return null
            }
        } catch (_: java.util.concurrent.CancellationException) {
            return null
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return null
        } catch (e: Exception) {
            // In idea.log with its cause, a warning at most once a minute: the daemon asks on every pass.
            val cause = (e as? java.util.concurrent.ExecutionException)?.cause ?: e
            val now = System.currentTimeMillis()
            if (now - lastRequestWarning >= 60_000) {
                lastRequestWarning = now
                REQUESTS_LOG.warn("A request to the Piwi editor service failed: ${cause.javaClass.simpleName}: ${cause.message}", cause)
            } else {
                REQUESTS_LOG.debug("A request to the Piwi editor service failed", cause)
            }
            return null
        }
    }
}
