package dev.piwitests.jetbrains

import com.google.gson.Gson
import com.google.gson.JsonElement
import com.intellij.execution.ExecutionException
import com.intellij.execution.configurations.GeneralCommandLine
import com.intellij.execution.filters.Filter
import com.intellij.execution.filters.OpenFileHyperlinkInfo
import com.intellij.execution.process.KillableColoredProcessHandler
import com.intellij.execution.process.ProcessEvent
import com.intellij.execution.process.ProcessListener
import com.intellij.ide.BrowserUtil
import com.intellij.notification.Notification
import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationType
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.components.service
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.SystemInfo
import com.intellij.openapi.util.text.StringUtil
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.wm.ToolWindowManager
import java.awt.datatransfer.StringSelection
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * The client commands the editor service names in summary lines and code
 * actions (`piwi.openInDashboard`, `piwi.runTests`, `piwi.openTrace`,
 * `piwi.openScreenshot`, `piwi.runCommand`, `piwi.copyAgentContext`, `piwi.copyText`, `piwi.desktopJob`,
 * `piwi.record`).
 */
object PiwiCommands {
    private val gson = Gson()

    private const val NOT_RUNNING = Glue.SERVICE_NOT_RUNNING

    /** How long a failure's trace or screenshot may take to download: a trace can weigh tens of megabytes. */
    private const val DOWNLOAD_TIMEOUT_MILLIS = 5 * 60_000L

    private inline fun <reified T> arg(value: Any?): T? = when (value) {
        is JsonElement -> gson.fromJson(value, T::class.java)
        null -> null
        else -> gson.fromJson(gson.toJsonTree(value), T::class.java)
    }

    /**
     * Debug with Piwi from a test's actions: its run (the arguments of `piwi.runTests`) once every file is saved, the
     * run reading them from disk, quietly: the service says itself why it refuses a debug run.
     */
    fun debug(project: Project, arguments: List<Any?>) {
        FileDocumentManager.getInstance().saveAllDocuments()
        arg<RunTestsArgs>(arguments.firstOrNull())?.let { runTests(project, it, quiet = true) }
    }

    fun execute(project: Project, command: String?, arguments: List<Any?>) {
        when (command) {
            "piwi.openInDashboard" -> arg<String>(arguments.firstOrNull())?.let { BrowserUtil.browse(it) }
            "piwi.runTests" -> arg<RunTestsArgs>(arguments.firstOrNull())?.let { runTests(project, it) }
            "piwi.openTrace" -> arg<TraceParams>(arguments.firstOrNull())?.let { openTrace(project, it) }
            "piwi.openScreenshot" -> arg<TraceParams>(arguments.firstOrNull())?.let { openScreenshot(project, it) }
            "piwi.runCommand" -> arg<RunCommandArgs>(arguments.firstOrNull())?.let { runCommand(project, it) }
            "piwi.copyAgentContext" -> arg<TraceParams>(arguments.firstOrNull())?.let { copyAgentContext(project, it) }
            "piwi.copyText" -> arg<String>(arguments.firstOrNull())?.let {
                CopyPasteManager.getInstance().setContents(StringSelection(it))
                PiwiNotifier.confirm(project, "Copied. Paste it to your agent.")
            }
            "piwi.desktopJob" -> arg<DesktopJobParams>(arguments.firstOrNull())?.let { desktopJob(project, it) }
            "piwi.record" -> {
                val file = fileOfUri(arg<String>(arguments.getOrNull(0)))
                val line = arg<Int>(arguments.getOrNull(1))
                if (file != null && line != null) recordAt(project, file, line)
            }
        }
    }

    /** Record here at the start of the 0-based `line` of `file`, opened in an editor first. */
    private fun recordAt(project: Project, file: com.intellij.openapi.vfs.VirtualFile, line: Int) {
        val editor = FileEditorManager.getInstance(project)
            .openTextEditor(com.intellij.openapi.fileEditor.OpenFileDescriptor(project, file, line, 0), true) ?: return
        PiwiRecordFlow.recordHere(project, editor, file, line)
    }

    /**
     * Pass a failure or a flaky test from the team instance to the desktop app, which waits for the developer to start
     * it.
     */
    fun desktopJob(project: Project, params: DesktopJobParams) {
        background(project, "Piwi: passing the job to the desktop app") {
            val server = project.service<PiwiProjectService>().server()
            val result = server?.desktopJob(params)?.orNull()
            notify(
                project,
                result?.message ?: if (server == null) NOT_RUNNING else Glue.SERVICE_NO_ANSWER,
                if (result?.ok == true) NotificationType.INFORMATION else NotificationType.WARNING,
            )
        }
    }

    /** Show a job's update, with the button that shares its verdict on the instance when it has one. */
    fun desktopJobChanged(project: Project, update: DesktopJobUpdate) {
        val notice = Glue.desktopJobNotice(update)
        val type = if (notice.warning) NotificationType.WARNING else NotificationType.INFORMATION
        val notification = PiwiNotifier.create(PiwiNotice.RESULT, notice.text, type)
        val jobId = update.jobId
        if (jobId != null) {
            for (label in notice.actions) {
                notification.addAction(NotificationAction.createSimpleExpiring(label) { shareDesktopJob(project, jobId) })
            }
        }
        notification.notify(project)
    }

    private fun shareDesktopJob(project: Project, jobId: String) {
        background(project, "Piwi: sharing the verdict") {
            val server = project.service<PiwiProjectService>().server()
            val result = server?.shareDesktopJob(ShareDesktopJobParams(jobId))?.orNull()
            val type = if (result?.ok == true) NotificationType.INFORMATION else NotificationType.WARNING
            val notification = PiwiNotifier.create(
                PiwiNotifier.kindOf(type),
                result?.message ?: if (server == null) NOT_RUNNING else Glue.SERVICE_NO_ANSWER,
                type,
            )
            result?.url?.let { url ->
                notification.addAction(NotificationAction.createSimpleExpiring("Open in the dashboard") { BrowserUtil.browse(url) })
            }
            notification.notify(project)
        }
    }

    /**
     * Run every test still failing or edited since its run, as `piwi/failures` lists them: of every Playwright config,
     * or of the one at `root`, from its node in the tool window.
     */
    fun rerunFailing(project: Project, root: String? = null) {
        background(project, "Piwi: resolving the failing tests") {
            val service = project.service<PiwiProjectService>()
            val runs = Glue.failingRuns(service.server()?.failures(FailuresParams(service.local().failuresGrouping))?.orNull(), root)
            if (runs.isEmpty()) notify(project, "No failing test to re-run.") else runInTurn(project, runs)
        }
    }

    /** Copy one block about a failure for a coding agent: the failure, its healing and its cluster's fix plan. */
    fun copyAgentContext(project: Project, params: TraceParams) {
        background(project, "Piwi: gathering the failure's context") {
            val text = project.service<PiwiProjectService>().server()?.agentContext(params)?.orNull()?.text
            if (text == null) {
                notify(project, "This failure is no longer in the latest run.", NotificationType.WARNING)
            } else {
                CopyPasteManager.getInstance().setContents(StringSelection(text))
                PiwiNotifier.confirm(project, "Copied. Paste it to your agent.")
            }
        }
    }

    /**
     * Say what a run started from the IDE, or a CI run of the branch, changed, as **Settings → Tools → Piwi** allows,
     * with the failures, the run's page and **Re-run failing** one click away.
     */
    fun runEnded(project: Project, ended: RunEnded) {
        val user = PiwiUserSettings.state()
        val verdict = Glue.runVerdict(ended, user.runNotifications, user.runNotificationsScope) ?: return
        val notification = PiwiNotifier.create(
            PiwiNotice.RESULT,
            com.intellij.openapi.util.text.StringUtil.escapeXmlEntities(verdict.text),
            if (verdict.warning) NotificationType.WARNING else NotificationType.INFORMATION,
            verdict.title,
        )
        for (label in verdict.actions) {
            notification.addAction(
                NotificationAction.createSimpleExpiring(label) {
                    when (label) {
                        Glue.OPEN_FAILURES -> PiwiFailuresToolWindowFactory.showFailures(project)
                        Glue.OPEN_IN_DASHBOARD -> ended.url?.let { BrowserUtil.browse(it) }
                        Glue.RERUN_FAILING -> rerunFailing(project)
                        Glue.ONLY_ON_FAILURE -> {
                            PiwiUserSettings.state().runNotifications = "failures"
                            PiwiNotifier.confirm(project, Glue.ONLY_ON_FAILURE_SET)
                        }
                        Glue.EmptyLink.SETTINGS.label -> ShowSettingsUtil.getInstance().showSettingsDialog(project, PiwiConfigurable::class.java)
                    }
                },
            )
        }
        notification.notify(project)
    }

    /**
     * Run tests in the Run tool window, pausing at the IDE's breakpoints as **Settings → Tools → Piwi** allows, and
     * started as the person chose for every run of the project (`Glue.withRunStart`: Run headed, Hold failures from
     * each run's start). With `quiet`, a command the service does not build is not said: the service says why it builds
     * no debug run.
     */
    fun runTests(project: Project, args: RunTestsArgs, quiet: Boolean = false) {
        background(project, "Piwi: resolving the tests") { startTests(project, args, quiet) }
    }

    /**
     * Run each of `runs` as [runTests] does, one after another: runs in one folder share its output folder and its web
     * server, so each starts once the one before it ended. Canceling the progress starts no more of them. Call it off the
     * event thread, in a task that shows progress.
     */
    private fun runInTurn(project: Project, runs: List<RunTestsArgs>) {
        for ((index, args) in runs.withIndex()) {
            ProgressManager.checkCanceled()
            if (project.isDisposed) return
            val ref = startTests(project, args, quiet = false) ?: continue
            if (index == runs.lastIndex) break
            ProgressManager.getInstance().progressIndicator?.text = "Piwi: run ${index + 1} of ${runs.size} running"
            if (!waitForEnd(project, ref)) return
        }
    }

    /**
     * Wait for the end of the run of `ref`, a rerun under its ref included (one that starts within
     * [RESTART_GRACE_MILLIS] of the end): false once the project or its run sessions are gone, when no other run may
     * start. A run whose process has not started within [START_LIMIT_MILLIS] of the wait for it (the IDE's runner
     * refused it, or its settings dialog was canceled) is waited for no more.
     */
    private fun waitForEnd(project: Project, ref: String): Boolean {
        var waited: CompletableFuture<Unit>? = null
        var since = System.currentTimeMillis()
        var graceTaken = false
        while (true) {
            if (project.isDisposed) return false
            val sessions = project.getServiceIfCreated(PiwiRunSessions::class.java) ?: return false
            val end = sessions.untilEnded(ref)
            if (end.isCancelled) return false
            if (end.isDone) {
                if (graceTaken) return true
                val until = System.currentTimeMillis() + RESTART_GRACE_MILLIS
                while (System.currentTimeMillis() < until) {
                    ProgressManager.checkCanceled()
                    Thread.sleep(WAIT_STEP_MILLIS)
                }
                graceTaken = true
                continue
            }
            graceTaken = false
            if (end !== waited) {
                waited = end
                since = System.currentTimeMillis()
            }
            if (!sessions.hasProcess(ref) && System.currentTimeMillis() - since > START_LIMIT_MILLIS) {
                sessions.ended(ref)
                return true
            }
            ProgressManager.checkCanceled()
            try {
                end.get(WAIT_STEP_MILLIS, TimeUnit.MILLISECONDS)
            } catch (_: TimeoutException) {
                // Still running: check for a cancel, then wait on.
            } catch (_: java.util.concurrent.CancellationException) {
                return false
            }
        }
    }

    /** How long [waitForEnd] waits for a run's end between two checks for a cancel. */
    private const val WAIT_STEP_MILLIS = 250L

    /** How long [waitForEnd] waits for the process of a run to start. */
    private const val START_LIMIT_MILLIS = 60_000L

    /** How long [waitForEnd] waits after a run's end for a rerun under its ref (the IDE's runner's Rerun) to start. */
    private const val RESTART_GRACE_MILLIS = 1_500L

    /** [runTests]' body, on the calling thread: the ref of the run it started, or null when it started none. */
    private fun startTests(project: Project, args: RunTestsArgs, quiet: Boolean): String? {
        val service = project.service<PiwiProjectService>()
        val user = service.user()
        // A plain Run pauses at the breakpoints with `always` alone; a Debug with Piwi run with `debug` too.
        val takes = Glue.takesBreakpoints(Glue.breakpointsMode(user.breakpoints), args)
        val breakpoints = if (takes) service.breakpoints() else emptyList()
        val started = Glue.withRunStart(args, user.runHeaded, user.runHoldFailures)
        val withBreakpoints = if (breakpoints.isEmpty()) started else started.copy(breakpoints = breakpoints.map { it.place })
        val server = service.server()
        val command = server?.runArgs(withBreakpoints)?.orNull()
        val refusal = when {
            server == null -> NOT_RUNNING
            command == null -> Glue.SERVICE_NO_ANSWER
            command.command.isNullOrBlank() || command.cwd == null ->
                "Piwi has no command for these tests: the instance knows none of them, or no instance is connected."
            else -> null
        }
        if (refusal == null) {
            return if (startRun(project, command!!, breakpoints, takes)) command.ref else null
        }
        if (!quiet) notify(project, refusal, NotificationType.WARNING)
        return null
    }

    /**
     * Run the nodes of the Tests tab, as the service builds their runs (`piwi/testRuns`): each node by the narrowest filter
     * Playwright takes for it, one run per config and set of projects, each started as [runTests] starts a run, once the
     * one before it ended ([runInTurn]). The files are saved first: a run reads the specs as saved.
     */
    fun runTestNodes(project: Project, nodes: List<String>, repeat: Int?, debug: Boolean) {
        FileDocumentManager.getInstance().saveAllDocuments()
        background(project, "Piwi: resolving the tests") {
            val server = project.service<PiwiProjectService>().server()
            val params = TestRunsParams(nodes, repeat = repeat, debug = debug.takeIf { it })
            val runs = server?.testRuns(params)?.orNull()
            when {
                server == null -> notify(project, NOT_RUNNING, NotificationType.WARNING)
                runs == null -> notify(project, Glue.SERVICE_NO_ANSWER, NotificationType.WARNING)
                runs.isEmpty() -> notify(project, "None of the selected tests can run from this checkout.", NotificationType.WARNING)
                else -> runInTurn(project, runs)
            }
        }
    }

    /**
     * Run a command line of the service: as a test run of its own when the service follows it (`RunCommandArgs.follow`,
     * `piwi/followCommand`), listed, paused and stopped as the others, the documents saved first so it runs the files as
     * they stand (a fix plan's edit just applied), else in the Run tool window as it is.
     */
    private fun runCommand(project: Project, args: RunCommandArgs) {
        if (args.follow != true) return run(project, args.cwd, args.command, args.env)
        background(project, "Piwi: starting the command") {
            ApplicationManager.getApplication().invokeAndWait(
                { FileDocumentManager.getInstance().saveAllDocuments() },
                ModalityState.defaultModalityState(),
            )
            val followed = project.service<PiwiProjectService>().server()?.followCommand(args)?.orNull()
            if (followed?.ref != null && !followed.command.isNullOrBlank()) {
                startRun(project, followed, emptyList())
            } else {
                run(project, args.cwd, args.command, args.env)
            }
        }
    }

    /** The notices of `RunCommand.notice` already shown: each is shown once. */
    private val noticesShown: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /**
     * Run the test whose `test(…)` call holds the 0-based position of the spec at `uri` (`piwi/testAt`), as [runTests]
     * does: by its id when Piwi knows it, else by its location, and with `repeat` by its location, that many times; or
     * with `wholeSpec` every test of the spec as saved, by its path; with `debug`, as Debug with Piwi. The spec is saved
     * first, since a run reads it from the disk; a balloon says when there is nothing to run.
     */
    fun runTestAt(project: Project, uri: String, line: Int, character: Int, wholeSpec: Boolean, repeat: Int? = null, debug: Boolean = false) {
        background(project, "Piwi: finding the test") {
            val found = project.service<PiwiProjectService>().server()?.testAt(TestAtParams(uri, line, character))?.orNull()
            val args = if (wholeSpec) {
                // Every test of the spec as saved, by its path, known to the instance or not.
                found?.spec?.location?.let { RunTestsArgs(uri, emptyList(), locations = listOf(it)) }
            } else {
                // Debug with Piwi: headed, each failure held at its line, the IDE's breakpoints taken.
                Glue.testAtRun(uri, found, repeat)?.let { if (debug) it.copy(headed = true, holdFailures = true, debugging = true) else it }
            }
            if (args != null) {
                saveSpec(project, uri)
                runTests(project, args)
            } else {
                notify(project, if (wholeSpec) "No Playwright config holds this file." else "The caret is in no test.")
            }
        }
    }

    /** Save the spec at `uri` when its document has unsaved changes, on the event thread, waiting for it. */
    private fun saveSpec(project: Project, uri: String) {
        val path = Glue.pathOfUri(uri) ?: return
        ApplicationManager.getApplication().invokeAndWait({
            if (project.isDisposed) return@invokeAndWait
            val file = LocalFileSystem.getInstance().findFileByNioFile(path) ?: return@invokeAndWait
            val documents = FileDocumentManager.getInstance()
            val document = documents.getCachedDocument(file) ?: return@invokeAndWait
            if (documents.isDocumentUnsaved(document)) documents.saveDocument(document)
        }, ModalityState.defaultModalityState())
    }

    /**
     * Run a test command of the service, built with the IDE's `breakpoints`: its notice shown once, and, when it can
     * pause in the browser (breakpoints, `PIWI_PAUSE_AT`, a `page.pause()`, `RunCommand.pauses`, or a Pause on its run
     * channel, `PIWI_RUN_CHANNEL`), the Send to editor pairing a locator picked while paused is posted to
     * (`PIWI_EDITOR_SEND`). Call it off the event thread. Whether it starts: false for a command with nothing to run, and
     * in an untrusted project.
     */
    fun startRun(
        project: Project,
        command: RunCommand,
        breakpoints: List<Glue.RunBreakpoint>,
        takes: Boolean = Glue.breakpointsMode(project.service<PiwiProjectService>().user().breakpoints) == "always",
    ): Boolean {
        val cwd = command.cwd ?: return false
        val line = command.command?.takeIf { it.isNotBlank() } ?: return false
        if (!project.service<PiwiProjectService>().trusted()) {
            notify(project, Glue.UNTRUSTED, NotificationType.WARNING)
            return false
        }
        command.notice?.let { if (noticesShown.add(it)) notify(project, it, NotificationType.WARNING) }
        PiwiGetStarted.done("run")
        command.ref?.let { project.service<PiwiRunSessions>().started(it, breakpoints, takes) }
        val base = command.env
        val pauses = base != null && (base.containsKey("PIWI_PAUSE_AT") || base.containsKey("PIWI_RUN_CHANNEL") || command.pauses == true)
        val address = if (pauses) PiwiSendHandler.runPairing() else null
        val env = if (base != null && address != null) base + ("PIWI_EDITOR_SEND" to address) else base
        // A run for a protected environment is confirmed for that run alone: the console runs it, with no Rerun, and no
        // run configuration of the IDE's runner keeps it.
        if (command.protected == true) {
            run(project, cwd, line, env, command.ref, command.label, command.name, rerunnable = false)
            return true
        }
        val args = Glue.playwrightTestArgs(line)
        if (args != null && PiwiUserSettings.state().playwrightRunner && PlaywrightRunnerGate.available()) {
            val ref = command.ref
            ApplicationManager.getApplication().invokeLater({
                // The console runs what the IDE's runner does not take. The runner's runs of the configuration, its
                // reruns and debug runs included, are followed by their ref (`PiwiRunSessions.followRunner`).
                val started = runCatching { PlaywrightRunnerLauncher.start(project, cwd, args, env.orEmpty(), ref, command.label, command.name) }
                    .getOrDefault(false)
                if (!started) run(project, cwd, line, env, ref, command.label, command.name)
            }, project.disposed)
            return true
        }
        if (args != null && PlaywrightRunnerGate.available()) offerRunner(project)
        run(project, cwd, line, env, command.ref, command.label, command.name)
        return true
    }

    /** The key under which the IDE's Playwright runner was offered, once per installation. */
    private const val RUNNER_OFFERED = "piwi.playwrightRunnerOffered"

    /**
     * Once per installation, at a run the IDE's Playwright runner could take while the plugin's console runs it: offer
     * the runner, which **Settings → Tools → Piwi** switches on too.
     */
    private fun offerRunner(project: Project) {
        val properties = com.intellij.ide.util.PropertiesComponent.getInstance()
        if (properties.getBoolean(RUNNER_OFFERED)) return
        properties.setValue(RUNNER_OFFERED, true)
        PiwiNotifier.create(PiwiNotice.OFFER, Glue.RUNNER_OFFER)
            .addAction(
                NotificationAction.createSimpleExpiring("Use the IDE's Playwright runner") {
                    val before = PiwiUserSettings.state().copy()
                    PiwiUserSettings.state().playwrightRunner = true
                    PiwiUserSettings.changed(before)
                },
            )
            .notify(project)
    }

    /** Tell the service a command it gave ended (`piwi/commandEnded`), off the event thread, then run `then`. */
    private fun commandEnded(project: Project, ended: CommandEndedParams, then: () -> Unit = {}) {
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                // The plugin may have been unloaded since the run started: its service is then gone.
                if (!project.isDisposed) project.getServiceIfCreated(PiwiProjectService::class.java)?.server()?.commandEnded(ended)
            } finally {
                then()
            }
        }
    }

    /** Download a failure's trace, for as long as [DOWNLOAD_TIMEOUT_MILLIS] or until Cancel, and open it in the trace viewer. */
    fun openTrace(project: Project, params: TraceParams) {
        background(project, "Piwi: downloading the trace") {
            val request = project.service<PiwiProjectService>().server()?.trace(params)
            val trace = request?.awaitCancellably(DOWNLOAD_TIMEOUT_MILLIS)
            when {
                trace?.command != null && trace.cwd != null -> run(project, trace.cwd, trace.command)
                request == null -> notify(project, NOT_RUNNING, NotificationType.WARNING)
                !request.isDone -> notify(project, "The trace did not download within ${DOWNLOAD_TIMEOUT_MILLIS / 60_000} minutes.", NotificationType.WARNING)
                else -> notify(project, "This failure has no trace to open.", NotificationType.WARNING)
            }
        }
    }

    /** Download a failure's screenshot and open it in an editor tab. */
    /** File an issue: the failure's cluster in the dashboard, or, when a ticket is linked already, which one. */
    fun fileIssue(project: Project, params: TraceParams) {
        background(project, "Piwi: looking for the failure's issue") {
            val server = project.service<PiwiProjectService>().server()
            val result = server?.fileIssue(params)?.orNull()
            val url = result?.url
            if (url != null) {
                BrowserUtil.browse(url)
                return@background
            }
            val type = if (result?.message != null && server != null) NotificationType.INFORMATION else NotificationType.WARNING
            val notification = PiwiNotifier.create(
                PiwiNotifier.kindOf(type),
                StringUtil.escapeXmlEntities(result?.message ?: if (server == null) NOT_RUNNING else Glue.SERVICE_NO_ANSWER),
                type,
            )
            result?.issueUrl?.let { issue ->
                notification.addAction(NotificationAction.createSimpleExpiring("Open the issue") { BrowserUtil.browse(issue) })
            }
            notification.notify(project)
        }
    }

    fun openScreenshot(project: Project, params: TraceParams) {
        background(project, "Piwi: downloading the screenshot") {
            val request = project.service<PiwiProjectService>().server()?.screenshot(params)
            val path = request?.awaitCancellably(DOWNLOAD_TIMEOUT_MILLIS)?.path
            val file = path?.let { LocalFileSystem.getInstance().refreshAndFindFileByNioFile(Path.of(it)) }
            when {
                file != null -> ApplicationManager.getApplication().invokeLater({
                    FileEditorManager.getInstance(project).openFile(file, true)
                }, project.disposed)
                request == null -> notify(project, NOT_RUNNING, NotificationType.WARNING)
                !request.isDone -> notify(project, "The screenshot did not download within ${DOWNLOAD_TIMEOUT_MILLIS / 60_000} minutes.", NotificationType.WARNING)
                else -> notify(project, "This failure has no screenshot to open.", NotificationType.WARNING)
            }
        }
    }

    /**
     * Run a command line in the Run tool window, in `cwd`, with `env` added to its environment: the process starts off
     * the event thread. With `ref`, the ref of the run it starts, the service hears when it ends
     * (`piwi/commandEnded`). The tool window's Rerun stops it if it runs, and starts the same command, ref included,
     * once the process ended and the service heard so: the rerun's workers start a session of their own; a command
     * not `rerunnable` (a protected environment's run) has no Rerun. Its tab says who started it when a person did not
     * (`label`).
     */
    fun run(
        project: Project,
        cwd: String,
        command: String,
        env: Map<String, String>? = null,
        ref: String? = null,
        label: String? = null,
        name: String? = null,
        rerunnable: Boolean = true,
    ) {
        val parts = Glue.splitCommand(command).toMutableList()
        if (parts.isEmpty()) return
        if (!project.service<PiwiProjectService>().trusted()) return notify(project, Glue.UNTRUSTED, NotificationType.WARNING)
        if (Glue.chained(command)) {
            // A chain (a fix plan's verification of several projects) is the shell's to run, one command after another.
            parts.clear()
            parts.addAll(if (SystemInfo.isWindows) listOf("cmd.exe", "/c", command) else listOf("/bin/sh", "-c", command))
        } else if (SystemInfo.isWindows && parts[0] in setOf("npx", "npm", "node")) {
            if (parts[0] != "node") parts[0] = "${parts[0]}.cmd"
        }
        ApplicationManager.getApplication().executeOnPooledThread {
            val handler = try {
                val commandLine = GeneralCommandLine(parts).withWorkDirectory(cwd).withCharset(Charsets.UTF_8)
                if (!env.isNullOrEmpty()) commandLine.withEnvironment(env)
                KillableColoredProcessHandler(commandLine)
            } catch (e: ExecutionException) {
                notify(project, "Could not run ${parts[0]}: ${e.message}", NotificationType.ERROR)
                // No process ran, so none will end: the service hears the command's end now.
                if (ref != null) {
                    if (!project.isDisposed) project.getServiceIfCreated(PiwiRunSessions::class.java)?.ended(ref)
                    commandEnded(project, CommandEndedParams(ref, null))
                }
                return@executeOnPooledThread
            }
            // Done once the process ended, and the service heard it: what Rerun waits for.
            val ended = CompletableFuture<Unit>()
            handler.addProcessListener(object : ProcessListener {
                override fun processTerminated(event: ProcessEvent) {
                    if (ref == null) ended.complete(Unit) else commandEnded(project, CommandEndedParams(ref, event.exitCode)) { ended.complete(Unit) }
                }
            })
            // A test run's tree takes its tests' events from now on, kept until its tab shows it.
            val relay = if (ref != null && !project.isDisposed) {
                TestTreeRelay(handler).also { project.service<PiwiRunTestTrees>().follow(ref, it) }
            } else {
                null
            }
            // Stop, among the run's controls, ends it; the service lists the run as starting until it reports.
            if (ref != null && !project.isDisposed) {
                project.service<PiwiRunSessions>().track(ref, handler)
                project.service<PiwiRunSessions>().remote.commandStarted(CommandStartedParams(ref))
            }
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed) {
                    handler.destroyProcess()
                } else {
                    val rerun: (() -> Unit)? = if (!rerunnable) null else {
                        {
                            if (ref != null) project.getServiceIfCreated(PiwiRunSessions::class.java)?.restarting(ref)
                            ended.thenRun { if (!project.isDisposed) run(project, cwd, command, env, ref, label, name) }
                            handler.destroyProcess()
                        }
                    }
                    PiwiRunTab.show(
                        project,
                        handler,
                        relay,
                        Glue.labeledRunName(name?.let { "Piwi: $it" } ?: Glue.runTabName(command), label),
                        RunOutputLinks(project, cwd),
                        ref,
                        rerun,
                    )
                }
            }
        }
    }

    /**
     * Show `message`, plain text, in a balloon. A notification's text is HTML, and a message may quote what a link or a
     * tested page wrote (a refused path, a debug run's suggested locator): it is escaped, so it shows as text alone. One
     * saying the service does not run or did not answer is a warning, a problem, and offers Restart the editor service
     * and Open the log.
     */
    fun notify(project: Project, message: String, type: NotificationType = NotificationType.INFORMATION) {
        val fixes = Glue.offersServiceFixes(message)
        val shown = if (fixes && type == NotificationType.INFORMATION) NotificationType.WARNING else type
        val notification = PiwiNotifier.create(PiwiNotifier.kindOf(shown), StringUtil.escapeXmlEntities(message), shown)
        if (fixes) withServiceFixes(project, notification)
        notification.notify(project)
    }

    /** `notification` with Restart the editor service and Open the log, for a message that the service does not run or did not answer. */
    fun withServiceFixes(project: Project, notification: Notification): Notification = notification
        .addAction(
            NotificationAction.createSimpleExpiring(Glue.EmptyLink.RESTART_SERVICE.label) {
                project.service<PiwiProjectService>().restartService()
            },
        )
        .addAction(NotificationAction.createSimple(Glue.EmptyLink.OPEN_LOG.label) { project.service<PiwiLog>().show() })

    private fun background(project: Project, title: String, body: () -> Unit) {
        ProgressManager.getInstance().run(object : Task.Backgroundable(project, title, true) {
            override fun run(indicator: ProgressIndicator) = body()
        })
    }
}

/**
 * Links the script files a run's output names relative to the run's folder (`[chromium] › tests/login.spec.ts:12:5`) to
 * their line; the IDE's console links absolute paths already.
 */
private class RunOutputLinks(private val project: Project, private val cwd: String) : Filter, DumbAware {
    override fun applyFilter(line: String, entireLength: Int): Filter.Result? {
        val links = Glue.fileLinks(line)
        if (links.isEmpty()) return null
        val start = entireLength - line.length
        val items = links.mapNotNull { link ->
            val file = runCatching { LocalFileSystem.getInstance().findFileByNioFile(Path.of(cwd).resolve(link.path)) }.getOrNull()
                ?: return@mapNotNull null
            Filter.ResultItem(start + link.start, start + link.end, OpenFileHyperlinkInfo(project, file, link.line - 1, (link.column ?: 1) - 1))
        }
        return if (items.isEmpty()) null else Filter.Result(items)
    }
}
