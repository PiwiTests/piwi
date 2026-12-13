package dev.piwitests.jetbrains

import com.intellij.execution.ExecutionManager
import com.intellij.execution.configurations.RunProfile
import com.intellij.execution.executors.DefaultRunExecutor
import com.intellij.execution.process.NopProcessHandler
import com.intellij.execution.runners.ExecutionEnvironmentBuilder
import com.intellij.icons.AllIcons
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.ActionPlaces
import com.intellij.openapi.actionSystem.ActionPromoter
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.ex.ActionManagerEx
import com.intellij.openapi.actionSystem.impl.SimpleDataContext
import com.intellij.openapi.application.WriteAction
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.command.undo.UndoManager
import com.intellij.openapi.components.service
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.Inlay
import com.intellij.openapi.editor.ex.DocumentEx
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.ex.FileEditorManagerEx
import com.intellij.openapi.fileEditor.impl.text.TextEditorProvider
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.wm.RegisterToolWindowTask
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.ui.TestDialog
import com.intellij.openapi.ui.TestDialogManager
import com.intellij.testFramework.PlatformTestUtil
import com.intellij.testFramework.fixtures.BasePlatformTestCase
import com.intellij.util.ui.UIUtil
import com.intellij.xdebugger.XDebugSession
import com.intellij.xdebugger.XDebuggerManager
import com.intellij.xdebugger.breakpoints.XBreakpointProperties
import com.intellij.xdebugger.breakpoints.XBreakpointType
import com.intellij.xdebugger.breakpoints.XLineBreakpointType
import java.awt.event.KeyEvent
import java.awt.event.MouseEvent
import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.io.File
import java.lang.reflect.Proxy
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import javax.imageio.ImageIO
import javax.swing.ImageIcon
import javax.swing.JToggleButton
import javax.swing.JLabel

/**
 * A run's client side, driven by the sessions the editor service would send: the execution point and the inlay above
 * it, the controls they and the actions send, the page of a headless stop, and the breakpoints sent as they change.
 */
class PiwiRunControlTest : BasePlatformTestCase() {
    private lateinit var sessions: PiwiRunSessions
    private lateinit var remote: RunRemote
    private val controls = CopyOnWriteArrayList<RunControlParams>()
    private val breakpoints = CopyOnWriteArrayList<SetRunBreakpointsParams>()
    private val editorBreakpoints = CopyOnWriteArrayList<SetBreakpointsParams>()
    private val pages = CopyOnWriteArrayList<PausedPageParams>()
    private val lanes = CopyOnWriteArrayList<LaneViewParams>()
    private val pins = CopyOnWriteArrayList<LanePinParams>()
    private val traces = CopyOnWriteArrayList<OpenTraceParams>()
    /** A lane whose trace ask waits here until the test lets it go. */
    private val traceGates = java.util.concurrent.ConcurrentHashMap<Int, java.util.concurrent.CountDownLatch>()
    private val ended = CopyOnWriteArrayList<CommandEndedParams>()
    private val commandsStarted = CopyOnWriteArrayList<CommandStartedParams>()
    private val started = CopyOnWriteArrayList<StopActionParams>()
    private val listed = CopyOnWriteArrayList<StopRequestsParams>()
    private val counted = CopyOnWriteArrayList<LocatorAtCaretParams>()
    private var requests = StopRequestsResult(true, "The test kept no response yet.", emptyList())
    private var count: (LocatorAtCaretParams) -> LocatorAtCaretResult = { LocatorAtCaretResult(true, "The outline is gone.", null, null) }
    private var image: PausedImage? = null
    private val picks = CopyOnWriteArrayList<PickAtParams>()
    private val drives = CopyOnWriteArrayList<DriveStopParams>()
    /**
     * The page's watches, its input and the stops given back as they reach `RunRemote`, each input answered
     * `inputMillis` after.
     */
    private val pageSends = CopyOnWriteArrayList<String>()
    private var inputMillis = 0L
    private val binds = CopyOnWriteArrayList<StopBindParams>()
    private val shares = CopyOnWriteArrayList<ShareRunParams>()
    private val answers = CopyOnWriteArrayList<AnswerAskParams>()
    private val holds = CopyOnWriteArrayList<HoldRunParams>()
    private var picked = PickAtResult(true, "getByRole('button', { name: 'Pay now' }) went to the editor, in place of the locator on the stopped line.", "getByRole('button', { name: 'Pay now' })")
    /** The version of a document the IDE gave the service: none until the platform tells it the document opened. */
    private var version: (Document) -> Int? = { (it as DocumentEx).modificationSequence }
    private lateinit var base: File

    override fun setUp() {
        super.setUp()
        sessions = project.service<PiwiRunSessions>()
        sessions.liveWarned = false
        sessions.windowWarned = false
        remote = sessions.remote
        sessions.remote = object : RunRemote {
            override fun control(params: RunControlParams): RunControlResult {
                controls += params
                return RunControlResult(true, "Asked.")
            }

            override fun answerAsk(params: AnswerAskParams): RunControlResult {
                answers += params
                return RunControlResult(true, "They see “Not now”.")
            }

            override fun shareRun(params: ShareRunParams): RunControlResult {
                shares += params
                return if (params.ref == "ed-off") {
                    RunControlResult(false, "This run cannot be shared live: its project's live view is off on the instance.")
                } else {
                    RunControlResult(true, if (params.on) "Sharing the run live on piwi.example.com." else "Stopped sharing the run.")
                }
            }

            override fun holdRun(params: HoldRunParams): RunControlResult {
                holds += params
                return RunControlResult(true, if (params.on) "A failure no pause bar shows waits at its line in this run until someone answers it." else "A failure of this run no pause bar shows goes on at once.")
            }

            override fun pausedPage(params: PausedPageParams): PausedPageResult {
                pages += params
                return PausedPageResult(image)
            }

            override fun pageView(params: PageViewParams): RunControlResult {
                pageSends += if (params.on) "view on" else "view off"
                return RunControlResult(true, "Watching.")
            }

            override fun pageInput(params: PageInputParams): RunControlResult {
                pageSends += if (params.release) "release" else params.events.joinToString { listOfNotNull(it.type, it.action, it.key).joinToString(" ") }
                Thread.sleep(inputMillis)
                return RunControlResult(true, "Played.")
            }

            override fun driveStop(params: DriveStopParams): RunControlResult {
                drives += params
                pageSends += if (params.on) "drive" else "give back"
                return RunControlResult(true, if (params.on) "You drive this stop." else "You gave this stop back.")
            }

            override fun laneView(params: LaneViewParams): RunControlResult {
                lanes += params
                return RunControlResult(true, "Watching.")
            }

            override fun lanePin(params: LanePinParams): RunControlResult {
                pins += params
                return RunControlResult(true, if (params.page == null) "You see the page the test shows." else "You see the page you chose.")
            }

            override fun ciWatch(params: CiWatchParams): RunControlResult = RunControlResult(true, "Watching.")

            override fun ciLetGo(params: CiLetGoParams): RunControlResult = RunControlResult(true, "The test goes on.")

            override fun ciControl(params: CiControlParams): RunControlResult = RunControlResult(true, "The test pauses before its next call.")

            override fun openTrace(params: OpenTraceParams): RunControlResult {
                traces += params
                traceGates[params.lane]?.await(10, java.util.concurrent.TimeUnit.SECONDS)
                return RunControlResult(true, "Playwright's trace viewer opened on the trace so far.")
            }

            override fun pickAt(params: PickAtParams): PickAtResult {
                picks += params
                return picked
            }

            override fun setBreakpoints(params: SetRunBreakpointsParams) {
                breakpoints += params
            }

            override fun setEditorBreakpoints(params: SetBreakpointsParams): Boolean {
                editorBreakpoints += params
                return true
            }

            override fun commandEnded(params: CommandEndedParams) {
                ended += params
            }

            override fun commandStarted(params: CommandStartedParams) {
                commandsStarted += params
            }

            override fun action(params: StopActionParams): RunControlResult {
                started += params
                return RunControlResult(true, "Started.")
            }

            override fun requests(params: StopRequestsParams): StopRequestsResult {
                listed += params
                return requests
            }

            override fun bind(params: StopBindParams): StopBindResult {
                binds += params
                val name = "piwi-${params.ref}-w${params.worker}"
                return if (params.on) StopBindResult(true, "Shared.", name, "npx playwright cli attach $name") else StopBindResult(true, "Not shared.")
            }

            override fun locatorAtCaret(params: LocatorAtCaretParams): LocatorAtCaretResult {
                counted += params
                return count(params)
            }

            override fun documentVersion(document: Document): Int? = version(document)
        }
        base = File(project.basePath!!).apply { mkdirs() }
    }

    override fun tearDown() {
        try {
            // The documents edited here are left as they are on disk, for the tests after.
            val documents = com.intellij.openapi.fileEditor.FileDocumentManager.getInstance()
            documents.unsavedDocuments.forEach { documents.reloadFromDisk(it) }
            sessions.sessions.keys.forEach { sessions.heard(RunSession(it, ended = true)) }
            sessions.lineChanged(null)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            sessions.remote = remote
            FileEditorManager.getInstance(project).openFiles.forEach { FileEditorManager.getInstance(project).closeFile(it) }
        } catch (e: Throwable) {
            addSuppressedException(e)
        } finally {
            super.tearDown()
        }
    }

    private fun file(path: String, text: String): VirtualFile {
        val io = File(base, path).apply {
            parentFile.mkdirs()
            writeText(text)
        }
        return LocalFileSystem.getInstance().refreshAndFindFileByIoFile(io)!!
    }

    private fun uri(file: VirtualFile) = file.toNioPath().toUri().toString()

    private fun test(retry: Int = 0) = RunTest("t1", listOf("pays"), null, 2, "chromium", retry, null)

    private fun stopped(ref: String, file: VirtualFile, line: Int, bar: Boolean, since: String) = RunSession(
        ref,
        base.path,
        listOf(
            RunWorker(
                0,
                0,
                "stopped",
                test(retry = 1),
                RunStop("pause", "Click getByRole('button', { name: 'Pay now' })", uri(file), line, 4, null, bar, since),
            ),
        ),
    )

    private fun running(ref: String) = RunSession(ref, base.path, listOf(RunWorker(0, 0, "running", test(retry = 1))))

    private val takes = listOf("pick", "record", "assert", "assert-region", "requests", "mock", "locator")

    /** A worker of `ref` stopped at `line` of `file` for `reason`, its reporter taking every code action. */
    private fun taking(ref: String, file: VirtualFile, line: Int, since: String, reason: String = "breakpoint", title: String = "Fill \"MORNING10\" getByLabel('Coupon code')") =
        RunSession(
            ref,
            base.path,
            listOf(RunWorker(0, 0, "stopped", test(retry = 1), RunStop(reason, title, uri(file), line, 4, null, true, since), takes = takes)),
        )

    private val coupon = listOf(
        "import { test } from '@playwright/test';",
        "",
        "test('applies a coupon', async ({ page }) => {",
        "  await page.goto('/cart');",
        "  await page.getByLabel('Coupon code').fill('MORNING10');",
        "  await page.getByRole('button', { name: 'Apply' }).click();",
        "});",
        "",
    ).joinToString("\n")

    private fun hear(session: RunSession) {
        sessions.heard(session)
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
    }

    /** The Worker tab watching the slot `lane` of `ref`, the tool window registered and in sight, for `block`. */
    private fun watched(ref: String, lane: Int, block: (com.intellij.openapi.wm.ToolWindow) -> Unit) {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        sessions.inSight = { true }
        try {
            sessions.showWorker(ref, lane)
            waitFor("the watch") { lanes.lastOrNull()?.takeIf { it.ref == ref && it.lane == lane && it.on } }
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            block(window)
        } finally {
            sessions.inSight = { it.isShowing }
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        }
    }

    private fun <T> waitFor(what: String, read: () -> T?): T {
        val deadline = System.currentTimeMillis() + 10_000
        while (System.currentTimeMillis() < deadline) {
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            read()?.let { return it }
            Thread.sleep(20)
        }
        throw AssertionError("timed out waiting for $what")
    }

    private val page = listOf(
        "export class CheckoutPage {",
        "  constructor(private readonly page: Page) {}",
        "  async pay() {",
        "    await this.page.getByRole('button', { name: 'Pay now' }).click();",
        "  }",
        "}",
        "",
    ).joinToString("\n")

    /**
     * A stop opens its file at its line, marked with the execution point and an inlay above it saying what is about to
     * run; the inlay's links, the gutter and the actions answer it; all of it goes once the test goes on.
     */
    fun testAStopIsTheExecutionPointWithItsControlsAboveIt() {
        val file = file("tests/pages/checkout.page.ts", page)
        hear(stopped("ed-1", file, 3, bar = true, since = "2026-10-25T10:00:00.000Z"))
        val editor = FileEditorManager.getInstance(project).selectedTextEditor!!
        assertEquals(file, editor.virtualFile)
        assertEquals(3, editor.caretModel.logicalPosition.line)
        val shown = sessions.shown()
        val highlighter = shown.highlighters.single()
        assertEquals(3, editor.document.getLineNumber(highlighter.startOffset))
        assertEquals(PiwiRunSessions.EXECUTION_POINT, highlighter.textAttributesKey)
        assertTrue(highlighter.gutterIconRenderer!!.tooltipText!!.contains("Paused · Click"))
        val inlay = shown.inlays.single()
        assertEquals(Inlay.Placement.ABOVE_LINE, inlay.placement)
        assertEquals(3, editor.document.getLineNumber(inlay.offset))
        val renderer = inlay.renderer as StopInlay
        assertEquals("Paused · Click getByRole('button', { name: 'Pay now' }) · attempt 2", renderer.text)
        // What is about to run, at the line's indentation, then the controls' links.
        val start = editor.offsetToXY(editor.document.getLineStartOffset(3) + 4).x
        assertNull(renderer.controlAt(inlay, start + 1))
        assertEquals(Glue.StopControl.FINISH, renderer.controlAt(inlay, renderer.calcWidthInPixels(inlay) - 1))

        myFixture.openFileInEditor(file)
        val actions = ActionManager.getInstance()
        assertFalse("Pause waits for a running test", myFixture.testAction(actions.getAction("Piwi.PauseRun")).isEnabled)
        assertTrue(myFixture.testAction(actions.getAction("Piwi.StepRun")).isEnabled)
        waitFor("the step") { controls.firstOrNull() }
        // A control names the stop it answers.
        val since = "2026-10-25T10:00:00.000Z"
        assertEquals(RunControlParams("ed-1", 0, "step", since = since), controls.single())
        myFixture.editor.caretModel.moveToOffset(myFixture.editor.document.getLineStartOffset(4))
        assertTrue(myFixture.testAction(actions.getAction("Piwi.RunToCaret")).isEnabled)
        waitFor("the run to the caret") { controls.getOrNull(1) }
        assertEquals(RunControlParams("ed-1", 0, "run-to", EditorBreakpoint(uri(file), 4), since), controls[1])

        val statusBar = PiwiStatusBarWidget(project)
        com.intellij.openapi.util.Disposer.register(testRootDisposable, statusBar)
        // The item shows the line the service composes (`piwi/runLineChanged`).
        sessions.lineChanged(RunLine("Piwi: paused · checkout.page.ts:4", "stopped"))
        statusBar.update()
        assertEquals("Piwi: paused · checkout.page.ts:4", (statusBar.component as javax.swing.JLabel).text)
        val manager = ActionManager.getInstance()
        val entries = statusBar.actions().getChildren(null).mapNotNull { manager.getId(it) }
        assertEquals(PiwiStatusBarWidget.RUN_ACTIONS.toList(), entries.take(PiwiStatusBarWidget.RUN_ACTIONS.size))

        hear(running("ed-1"))
        assertEquals(PiwiRunSessions.Shown(emptyList(), emptyList(), null, null), sessions.shown())
        assertTrue(myFixture.testAction(actions.getAction("Piwi.PauseRun")).isEnabled)
        waitFor("the pause") { controls.getOrNull(2) }
        assertEquals(RunControlParams("ed-1", action = "pause"), controls[2])
        assertFalse(myFixture.testAction(actions.getAction("Piwi.ResumeRun")).isEnabled)
    }

    /**
     * Two lines written above a stop: its mark follows the line, an editor opened later draws it there too, a control at
     * the caret finds it there, and Run to caret runs to the caret's line as the run's code has it.
     */
    fun testAStopFollowsTheEditsAboveItAndRunToCaretMapsTheCaretBack() {
        val file = file("tests/pages/checkout.page.ts", page)
        hear(stopped("ed-4", file, 3, bar = true, since = "2026-10-25T10:00:04.000Z"))
        val document = FileEditorManager.getInstance(project).selectedTextEditor!!.document
        WriteCommandAction.runWriteCommandAction(project) { document.insertString(0, "// one\n// two\n") }
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(5, sessions.stops().single().stop.line)
        assertEquals(5, document.getLineNumber(sessions.shown().highlighters.single().startOffset))
        // An editor opened now, and the stop heard again as the service sends it, still at the run's line.
        val later = EditorFactory.getInstance().createEditor(document, project)
        try {
            hear(stopped("ed-4", file, 3, bar = true, since = "2026-10-25T10:00:04.000Z"))
            val inlays = sessions.shown().inlays
            assertEquals(2, inlays.size)
            assertEquals(listOf(5, 5), inlays.map { document.getLineNumber(it.offset) })
        } finally {
            EditorFactory.getInstance().releaseEditor(later)
        }
        myFixture.openFileInEditor(file)
        myFixture.editor.caretModel.moveToOffset(document.getLineStartOffset(6))
        assertTrue(myFixture.testAction(ActionManager.getInstance().getAction("Piwi.RunToCaret")).isEnabled)
        waitFor("the run to the caret") { controls.firstOrNull() }
        assertEquals(RunControlParams("ed-4", 0, "run-to", EditorBreakpoint(uri(file), 4), "2026-10-25T10:00:04.000Z"), controls.single())
        // A line written since: the running test has none, and nothing is asked.
        myFixture.editor.caretModel.moveToOffset(document.getLineStartOffset(1))
        myFixture.testAction(ActionManager.getInstance().getAction("Piwi.RunToCaret"))
        Thread.sleep(200)
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(1, controls.size)
    }

    /**
     * A rerun under the ref of a run that ended (the Run tool window's Rerun starts the configuration again, its
     * environment as it was) maps its lines from when it is heard: the edits made between the runs are in its code.
     */
    fun testARerunUnderTheRefOfARunThatEndedMapsItsLinesFromItsOwnStart() {
        val file = file("tests/pages/checkout.page.ts", page)
        myFixture.openFileInEditor(file)
        val document = myFixture.editor.document
        // Another run stays live meanwhile, so the edits are followed.
        hear(running("ed-13"))
        hear(running("ed-12"))
        hear(RunSession("ed-12", base.path, emptyList(), ended = true))
        WriteCommandAction.runWriteCommandAction(project) { document.insertString(0, "// one\n// two\n// three\n") }
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        hear(stopped("ed-12", file, 6, bar = true, since = "2026-10-25T10:00:12.000Z"))
        assertEquals(6, sessions.stops().single { it.ref == "ed-12" }.stop.line)
        // An edit while the rerun is live moves its stop.
        WriteCommandAction.runWriteCommandAction(project) { document.insertString(0, "// four\n") }
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(7, sessions.stops().single { it.ref == "ed-12" }.stop.line)
    }

    /**
     * At a stop whose reporter takes them, the inlay and the actions offer the code actions: Assert starts at the
     * caret's stop, and Mock a request lists the responses, the latest first, and mocks the one chosen.
     */
    fun testAStopOffersTheCodeActionsItsReporterTakes() {
        val file = file("tests/coupon.spec.ts", coupon)
        val since = "2026-10-25T10:00:07.000Z"
        hear(taking("ed-7", file, 4, since))
        val inlay = sessions.shown().inlays.single()
        val renderer = inlay.renderer as StopInlay
        // The inlay as VS Code's row: Resume, Step and Finish, then Write code…, which opens the code actions.
        assertEquals(listOf(Glue.StopControl.RESUME, Glue.StopControl.STEP, Glue.StopControl.FINISH, Glue.WriteCode), renderer.links)
        assertEquals(Glue.WriteCode, renderer.controlAt(inlay, renderer.calcWidthInPixels(inlay) - 1))
        assertEquals(Glue.StopAction.entries, Glue.stopActions(sessions.stops().single()))
        val popup = sessions.stopActions(sessions.stops().single()).getChildren(null).mapNotNull { it.templatePresentation.text }
        assertEquals(listOf("Resume", "Step", "Run to the caret", "Finish", PiwiRunSessions.SHOW_PAUSED_PAGE) + Glue.StopAction.entries.map { it.label }, popup)

        myFixture.openFileInEditor(file)
        val actions = ActionManager.getInstance()
        assertTrue(myFixture.testAction(actions.getAction("Piwi.AssertAtStop")).isEnabled)
        assertEquals(StopActionParams("ed-7", 0, since, "assert"), waitFor("the assert") { started.firstOrNull() })

        val cart = StopRequest(1, "GET", "http://localhost:3000/api/cart", 200, "application/json", 12, 840.0)
        val pay = StopRequest(2, "POST", "http://localhost:3000/api/pay", 402, "", null, 900.0)
        requests = StopRequestsResult(true, "The test kept 2 responses.", listOf(cart, pay))
        val offered = CopyOnWriteArrayList<List<StopRequest>>()
        sessions.chooseRequest = { list, chosen ->
            offered += list
            chosen(list.last())
        }
        assertTrue(myFixture.testAction(actions.getAction("Piwi.MockAtStop")).isEnabled)
        assertEquals(StopActionParams("ed-7", 0, since, "mock", 1), waitFor("the mock") { started.getOrNull(1) })
        assertEquals(StopRequestsParams("ed-7", 0, since), listed.single())
        assertEquals(listOf(listOf(pay, cart)), offered.toList())

        // At a headless stop, Mock a request alone.
        val headless = taking("ed-7", file, 4, "2026-10-25T10:00:07.500Z")
        hear(headless.copy(workers = headless.workers!!.map { w -> w.copy(stop = w.stop!!.copy(bar = false)) }))
        assertEquals(listOf(Glue.StopAction.MOCK), Glue.stopActions(sessions.stops().single()))
        assertEquals(Glue.WriteCode, (sessions.shown().inlays.single().renderer as StopInlay).links.last())
        assertFalse(myFixture.testAction(actions.getAction("Piwi.AssertAtStop")).isEnabled)
    }

    /**
     * The runs' MCP server's token is the project's, in the password safe: one the service tells (the kept port was
     * taken, or the token reset) replaces it, with its port, so the next start sends both.
     */
    fun testATokenTheServiceTellsIsKeptForTheProjectsNextStart() {
        val service = project.service<PiwiProjectService>()
        val port = service.local().agentsPort
        val kept = service.agentsOptions()["token"] as String
        assertTrue(Glue.isAgentsToken(kept))
        assertEquals(kept, service.agentsOptions()["token"])
        val told = Glue.newAgentsToken()
        try {
            service.agentsHeard(AgentsResult("http://127.0.0.1:41999/mcp", told, "Moved."))
            val until = System.currentTimeMillis() + 10_000
            while (service.agentsOptions()["token"] != told && System.currentTimeMillis() < until) Thread.sleep(20)
            assertEquals(told, service.agentsOptions()["token"])
            assertEquals(41999, service.agentsOptions()["port"])
            // A token that is not one the service takes is never kept.
            service.agentsHeard(AgentsResult("http://127.0.0.1:41999/mcp", "short", "No."))
            Thread.sleep(200)
            assertEquals(told, service.agentsOptions()["token"])
        } finally {
            service.local().agentsPort = port
        }
    }

    /**
     * A stop whose reporter takes it offers to share its browser with Playwright's own tools, in its popup and under
     * Tools → Piwi, and shares it only once the person said yes to the warning.
     */
    fun testAStopsBrowserIsSharedWithPlaywrightToolsOnlyOnceThePersonSaidYes() {
        val file = file("tests/coupon.spec.ts", coupon)
        val since = "2026-10-25T10:00:09.000Z"
        val stop = taking("ed-9", file, 4, since)
        hear(stop.copy(workers = stop.workers!!.map { it.copy(takes = takes + "bind") }))
        val popup = sessions.stopActions(sessions.stops().single()).getChildren(null).mapNotNull { it.templatePresentation.text }
        assertEquals(PiwiRunSessions.SHARE_WITH_PLAYWRIGHT, popup.last())
        myFixture.openFileInEditor(file)
        val share = ActionManager.getInstance().getAction("Piwi.ShareWithPlaywright")
        TestDialogManager.setTestDialog(TestDialog.NO)
        try {
            assertTrue(myFixture.testAction(share).isEnabled)
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertTrue(binds.isEmpty())
        TestDialogManager.setTestDialog(TestDialog.OK)
        try {
            myFixture.testAction(share)
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        assertEquals(StopBindParams("ed-9", 0, since, true), waitFor("the share") { binds.firstOrNull() })
        // A stop whose reporter does not take it offers none.
        hear(taking("ed-9", file, 4, "2026-10-25T10:00:09.500Z"))
        assertFalse(myFixture.testAction(share).isEnabled)
    }

    /**
     * Share the run live asks what it sends the first time in the project alone, and shares nothing on a no; a run that
     * cannot be shared is asked without the warning, and the service says why; Stop sharing applies once a run is.
     */
    fun testARunIsSharedLiveOnlyOnceThePersonSaidYesTheFirstTime() {
        val page = "https://piwi.example.com/test-runs/42"
        val share = ActionManager.getInstance().getAction("Piwi.ShareRunLive")
        val stop = ActionManager.getInstance().getAction("Piwi.StopSharingRun")
        hear(running("ed-live").copy(live = RunLive(false, null, page, 0)))
        assertFalse(myFixture.testAction(stop).isEnabled)
        // The warning names what goes out, and to whom.
        val asked = mutableListOf<String>()
        TestDialogManager.setTestDialog { message ->
            asked += message
            Messages.CANCEL
        }
        try {
            assertTrue(myFixture.testAction(share).isEnabled)
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(listOf(Glue.shareLiveWarning(page)), asked)
        assertTrue(shares.isEmpty())
        TestDialogManager.setTestDialog(TestDialog.OK)
        try {
            myFixture.testAction(share)
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        assertEquals(ShareRunParams("ed-live", true), waitFor("the share") { shares.firstOrNull() })
        // Shared once, the IDE asks no more in this session.
        hear(running("ed-live").copy(live = RunLive(false, null, page, 0)))
        TestDialogManager.setTestDialog { throw AssertionError("asked again") }
        try {
            myFixture.testAction(share)
            waitFor("the second share") { shares.getOrNull(1) }
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        hear(running("ed-live").copy(live = RunLive(true, null, page, 2)))
        assertEquals(2, sessions.controls().liveViewers)
        // Stop sharing asks first, and a no keeps the share.
        val stopAsked = mutableListOf<String>()
        TestDialogManager.setTestDialog { message ->
            stopAsked += message
            if (stopAsked.size == 1) Messages.NO else Messages.YES
        }
        try {
            assertTrue(myFixture.testAction(stop).isEnabled)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertEquals(2, shares.size)
            myFixture.testAction(stop)
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        assertEquals(List(2) { Glue.stopSharingQuestion(RunLive(true, null, page, 2)) }, stopAsked)
        assertEquals(ShareRunParams("ed-live", false), waitFor("the stop") { shares.getOrNull(2) })
    }

    /**
     * The running call's line of a watched slot carries an inlay naming the worker and the call, follows the edits
     * above it, and goes as the service says, as the test ends, at a stop and as the run ends.
     */
    fun testTheRunningLineIsMarkedUntilTheTestEndsOrStops() {
        val file = file("tests/coupon.spec.ts", coupon)
        myFixture.openFileInEditor(file)
        hear(RunSession("ed-run", base.path, listOf(RunWorker(0, 1, "running", test()))))
        watched("ed-run", 1) { runningLineMarked(file) }
    }

    private fun runningLineMarked(file: VirtualFile) {
        val call = RunningCall("t1", "Click getByRole('button', { name: 'Apply' })", uri(file), 5)
        fun mark(line: RunningLine) {
            sessions.runningLine(line)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        }
        fun inlayLine() = myFixture.editor.inlayModel.getAfterLineEndElementsInRange(0, myFixture.editor.document.textLength)
            .filter { it.renderer is RunningLineInlay }.map { myFixture.editor.document.getLineNumber(it.offset) }
        mark(RunningLine("ed-run", 1, 0, call))
        assertEquals(listOf("Piwi: Worker 2 runs Click getByRole('button', { name: 'Apply' })"), sessions.runningShown())
        assertEquals(listOf(5), inlayLine())
        // The next call moves it; the service's none takes it away.
        mark(RunningLine("ed-run", 1, 0, call.copy(line = 4, title = "Fill \"MORNING10\" getByLabel('Coupon code')")))
        assertEquals(listOf(4), inlayLine())
        mark(RunningLine("ed-run", 1, 0, null))
        assertEquals(emptyList<String>(), sessions.runningShown())
        // The test ended or stopped, the run ended: it goes whatever the service says after.
        mark(RunningLine("ed-run", 1, 0, call))
        assertEquals(1, sessions.runningShown().size)
        hear(RunSession("ed-run", base.path, listOf(RunWorker(0, 1, "running", RunTest("t2", listOf("next"))))))
        assertEquals(emptyList<String>(), sessions.runningShown())
        hear(RunSession("ed-run", base.path, listOf(RunWorker(0, 1, "running", test()))))
        assertEquals(1, sessions.runningShown().size)
        val stop = RunStop("pause", "Click getByRole('button', { name: 'Apply' })", uri(file), 5, 4, null, false, "2026-10-25T10:00:07.000Z")
        hear(RunSession("ed-run", base.path, listOf(RunWorker(0, 1, "stopped", test(), stop))))
        assertEquals(emptyList<String>(), sessions.runningShown())
        hear(RunSession("ed-run", base.path, listOf(RunWorker(0, 1, "running", test()))))
        assertEquals(1, sessions.runningShown().size)
        hear(RunSession("ed-run", ended = true))
        assertEquals(emptyList<String>(), sessions.runningShown())
        assertEquals(emptyList<Int>(), inlayLine())
    }

    /** The line a Pause waits at is marked with End the test while the worker waits there, and goes as it stops. */
    fun testTheLineAPauseWaitsAtIsMarkedUntilTheTestStops() {
        val file = file("tests/coupon.spec.ts", coupon)
        myFixture.openFileInEditor(file)
        val waiting = RunWaiting("Click getByRole('button', { name: 'Apply' })", uri(file), 5, "2026-10-25T10:00:00.000Z", true)
        fun inlayLines() = myFixture.editor.inlayModel.getAfterLineEndElementsInRange(0, myFixture.editor.document.textLength)
            .filter { it.renderer is WaitingLineInlay }.map { myFixture.editor.document.getLineNumber(it.offset) }
        hear(RunSession("ed-wait", base.path, listOf(RunWorker(0, 1, "running", test(), pausing = true, waiting = waiting))))
        assertEquals(listOf("Piwi: Worker 2 · Pausing · waits in Click getByRole('button', { name: 'Apply' })"), sessions.waitingShown())
        assertEquals(listOf(5), inlayLines())
        // The worker stopped: the line goes.
        val stop = RunStop("pause", "Click getByRole('button', { name: 'Apply' })", uri(file), 5, 4, null, false, "2026-10-25T10:00:07.000Z")
        hear(RunSession("ed-wait", base.path, listOf(RunWorker(0, 1, "stopped", test(), stop))))
        assertEquals(emptyList<String>(), sessions.waitingShown())
        assertEquals(emptyList<Int>(), inlayLines())
        hear(RunSession("ed-wait", ended = true))
    }

    /** Each slot's running line is marked, watched or not, the slots at the same line named in one inlay. */
    fun testEverySlotsRunningLineIsMarkedOneInlayALine() {
        val file = file("tests/coupon.spec.ts", coupon)
        myFixture.openFileInEditor(file)
        val call = RunningCall("t1", "Click getByRole('button', { name: 'Apply' })", uri(file), 5)
        hear(RunSession("ed-late", base.path, listOf(RunWorker(0, 1, "running", test()), RunWorker(1, 0, "running", test()))))
        fun inlays() = myFixture.editor.inlayModel.getAfterLineEndElementsInRange(0, myFixture.editor.document.textLength)
            .filter { it.renderer is RunningLineInlay }.map { (it.renderer as RunningLineInlay).text }
        // No slot is watched: each slot's line the service tells is marked, the slots at one line in one inlay.
        sessions.runningLine(RunningLine("ed-late", 1, 0, call))
        sessions.runningLine(RunningLine("ed-late", 0, 1, call))
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(listOf("Piwi: Worker 1, Worker 2 run Click getByRole('button', { name: 'Apply' })"), inlays())
        sessions.runningLine(RunningLine("ed-late", 0, 1, call.copy(title = "Fill \"MORNING10\" getByLabel('Coupon code')")))
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(
            listOf("Piwi: Worker 1 runs Fill \"MORNING10\" getByLabel('Coupon code'); Worker 2 runs Click getByRole('button', { name: 'Apply' })"),
            inlays(),
        )
        sessions.runningLine(RunningLine("ed-late", 0, 1, call.copy(line = 4)))
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(2, inlays().size)
        // Watching a slot and ending the watch leaves the lines to the service.
        watched("ed-late", 1) {}
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(2, sessions.runningShown().size)
    }

    /**
     * A running line in a file no editor shows reads nothing from disk and is drawn once an editor opens the file; a
     * closed editor is let go of.
     */
    fun testTheRunningLineReadsNoFileAndLetsGoOfAClosedEditor() {
        val file = file("tests/running-unread.spec.ts", coupon)
        val call = RunningCall("t1", "Click getByRole('button', { name: 'Apply' })", uri(file), 5)
        hear(RunSession("ed-unread", base.path, listOf(RunWorker(0, 1, "running", test()))))
        watched("ed-unread", 1) {
            sessions.runningLine(RunningLine("ed-unread", 1, 0, call))
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertNull(FileDocumentManager.getInstance().getCachedDocument(file))
            assertEquals(emptyList<String>(), sessions.runningShown())
            myFixture.openFileInEditor(file)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertEquals(1, sessions.runningShown().size)
            assertEquals(1, sessions.runningEditors())
            FileEditorManager.getInstance(project).closeFile(file)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertEquals(0, sessions.runningEditors())
        }
    }

    /** A page line of the watched slot, one console error saying `text`. */
    private fun pageLine(ref: String, lane: Int, text: String) {
        sessions.laneLayer(LaneViewLayer(ref, lane, 0, "t1", "events", event = PageEvent("console", text)))
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
    }

    /**
     * The Page tab selected hides the Worker tab, and the slot's watch goes on, its lines still written; the watch ends
     * only once neither tab is in sight.
     */
    fun testThePageTabKeepsTheWatchWhileItShows() {
        hear(RunSession("ed-page", base.path, listOf(RunWorker(0, 1, "running", test(), watchable = true))))
        watched("ed-page", 1) { window ->
            pageLine("ed-page", 1, "first of the page tab")
            val pageTab = waitFor("the Page tab") { window.contentManager.findContent(PiwiRunSessions.PAGE_TAB) }
            val worker = window.contentManager.findContent("Worker 2").component as PausedPagePanel
            sessions.inSight = { it !is PausedPagePanel }
            worker.visibilityChanged?.invoke(false)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertTrue(lanes.none { !it.on })
            pageLine("ed-page", 1, "second of the page tab")
            assertEquals("  Console error: second of the page tab", sessions.pageWritten.lastOrNull())
            // Neither tab in sight: the watch ends.
            sessions.inSight = { false }
            val shown = pageTab.component
            shown.hierarchyListeners.forEach {
                it.hierarchyChanged(java.awt.event.HierarchyEvent(shown, java.awt.event.HierarchyEvent.HIERARCHY_CHANGED, shown, shown.parent, java.awt.event.HierarchyEvent.SHOWING_CHANGED.toLong()))
            }
            assertEquals(LaneViewParams("ed-page", 1, false), waitFor("the watch's end") { lanes.lastOrNull()?.takeIf { !it.on } }.copy(layers = null))
        }
    }

    /** The Page tab the person closed stays closed until the next run. */
    fun testAClosedPageTabStaysClosedUntilTheNextRun() {
        hear(RunSession("ed-closed", base.path, listOf(RunWorker(0, 1, "running", test(), watchable = true))))
        watched("ed-closed", 1) { window ->
            pageLine("ed-closed", 1, "before the close")
            val pageTab = waitFor("the Page tab") { window.contentManager.findContent(PiwiRunSessions.PAGE_TAB) }
            window.contentManager.removeContent(pageTab, true)
            pageLine("ed-closed", 1, "while closed")
            assertNull(window.contentManager.findContent(PiwiRunSessions.PAGE_TAB))
            assertFalse(sessions.pageWritten.any { it.contains("while closed") })
            hear(RunSession("ed-next", base.path, listOf(RunWorker(0, 0, "running", test()))))
            pageLine("ed-closed", 1, "after the next run began")
            assertNotNull(waitFor("the Page tab again") { window.contentManager.findContent(PiwiRunSessions.PAGE_TAB) })
            assertEquals("  Console error: after the next run began", sessions.pageWritten.lastOrNull())
        }
    }

    /** Stop sharing for a run that ended or stopped being shared asks nothing, sends nothing and says so. */
    fun testStopSharingARunNoLongerSharedSaysSoAndAsksNothing() {
        val said = CopyOnWriteArrayList<String>()
        project.messageBus.connect(testRootDisposable).subscribe(
            com.intellij.notification.Notifications.TOPIC,
            object : com.intellij.notification.Notifications {
                override fun notify(notification: com.intellij.notification.Notification) {
                    said += com.intellij.openapi.util.text.StringUtil.unescapeXmlEntities(notification.content)
                }
            },
        )
        val page = "https://piwi.example.com/test-runs/42"
        hear(running("ed-gone").copy(live = RunLive(true, null, page, 1)))
        hear(RunSession("ed-gone", ended = true))
        val asked = mutableListOf<String>()
        TestDialogManager.setTestDialog { message ->
            asked += message
            Messages.YES
        }
        try {
            sessions.shareLive(false, "ed-gone")
            hear(running("ed-unshared").copy(live = RunLive(false, null, page, 0)))
            sessions.shareLive(false, "ed-unshared")
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        assertEquals(List(2) { Glue.SHARE_ENDED }, waitFor("both said") { said.takeIf { it.size == 2 } })
        assertEquals(emptyList<String>(), asked)
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertTrue(shares.isEmpty())
    }

    /**
     * With no instance, the status bar shows the service's line of the runs, counted as their own processes tell the
     * hub, never in the error color, its icon badged while a stop waits for the person, until no run is left.
     */
    fun testTheStatusBarShowsTheServicesLineOfTheRuns() {
        val statusBar = PiwiStatusBarWidget(project)
        com.intellij.openapi.util.Disposer.register(testRootDisposable, statusBar)
        val label = statusBar.component as StatusLabel
        hear(running("ed-count").copy(progress = RunProgress(total = 9, done = 4, failed = 1)))
        sessions.lineChanged(RunLine("Piwi: 4 of 9 · 1 failed", "running"))
        statusBar.update()
        assertEquals("Piwi: 4 of 9 · 1 failed", label.text)
        // A run in progress is never the alarm.
        assertFalse(label.error)
        assertEquals(
            LiveRun(status = "running", done = 4, total = 9, failed = 1, own = true, ref = "ed-count") to base.path,
            Glue.ownRunInProgress(emptyList(), sessions.sessions),
        )
        // A held failure that calls for the person badges the failure's icon until it is answered.
        sessions.lineChanged(RunLine("Piwi: held at its failure · cart.spec.ts:3", "held", calls = 1))
        statusBar.update()
        assertEquals("Piwi: held at its failure · cart.spec.ts:3", label.text)
        assertNotSame(PiwiIcons.FAILED, label.icon)
        sessions.lineChanged(RunLine("Piwi: held at its failure · cart.spec.ts:3", "held"))
        statusBar.update()
        assertSame(PiwiIcons.FAILED, label.icon)
        sessions.lineChanged(null)
        statusBar.update()
        assertFalse(label.text.startsWith("Piwi: held"))
        assertFalse(label.text.contains("of 9"))
    }

    /**
     * The status bar's menu on a share leads with the run page, its link and Stop sharing, which stops the share only
     * once the person confirms; while a test is stopped, the share's entries follow the run's controls.
     */
    fun testTheStatusBarsMenuOnAShareOpensCopiesAndStopsAfterAsking() {
        val page = "https://piwi.example.com/test-runs/42"
        hear(running("ed-live").copy(live = RunLive(true, null, page, 1), page = RunPage(42, page)))
        val statusBar = PiwiStatusBarWidget(project)
        com.intellij.openapi.util.Disposer.register(testRootDisposable, statusBar)
        sessions.lineChanged(RunLine("Piwi: shared live · 1 view", "live"))
        statusBar.update()
        assertEquals("Piwi: shared live · 1 view", (statusBar.component as JLabel).text)
        fun entries() = statusBar.actions().getChildren(null).filter { it !is com.intellij.openapi.actionSystem.Separator }
        val first = entries().take(3)
        assertEquals(
            listOf("Open the run page", "Copy the run page's link", "Stop sharing the run"),
            first.map { it.templatePresentation.text },
        )
        // The run's page is offered once.
        assertEquals(1, entries().count { it.templatePresentation.text == "Open run #42" || it.templatePresentation.text == "Open the run page" })
        val event = AnActionEvent.createFromDataContext(ActionPlaces.STATUS_BAR_PLACE, null, SimpleDataContext.getProjectContext(project))
        first[1].actionPerformed(event)
        assertEquals(page, com.intellij.openapi.ide.CopyPasteManager.getInstance().getContents(java.awt.datatransfer.DataFlavor.stringFlavor))
        val asked = mutableListOf<String>()
        TestDialogManager.setTestDialog { message ->
            asked += message
            if (asked.size == 1) Messages.NO else Messages.YES
        }
        try {
            first[2].actionPerformed(event)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertTrue("a no stops nothing", shares.isEmpty())
            first[2].actionPerformed(event)
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        assertEquals(List(2) { Glue.stopSharingQuestion(RunLive(true, null, page, 1)) }, asked)
        assertEquals(ShareRunParams("ed-live", false), waitFor("the stop") { shares.firstOrNull() })
        // A stop leads the item: the share's entries follow the run's controls.
        val file = file("tests/pages/checkout.page.ts", this.page)
        hear(stopped("ed-live", file, 3, bar = true, since = "2026-10-25T10:00:04.000Z").copy(live = RunLive(true, null, page, 1)))
        statusBar.update()
        val labels = entries().map { it.templatePresentation.text }
        assertTrue(labels.indexOf("Stop sharing the run") > labels.indexOf("Stop the run"))
    }

    /**
     * The first share chooses the project's runs: their own warning comes, and its yes shares them; a later share of the
     * project's runs asks no more, and stopping them asks to confirm.
     */
    fun testTheFirstShareMayShareTheProjectsRunsAfterTheirOwnWarning() {
        val page = "https://piwi.example.com/test-runs/42"
        hear(running("ed-live").copy(live = RunLive(false, null, page, 0)))
        val asked = mutableListOf<String>()
        TestDialogManager.setTestDialog { message ->
            asked += message
            if (asked.size == 1) Messages.NO else Messages.YES
        }
        try {
            myFixture.testAction(ActionManager.getInstance().getAction("Piwi.ShareRunLive"))
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(listOf(Glue.shareLiveWarning(page), Glue.shareLiveWarning(page, window = true)), asked)
        assertEquals(ShareRunParams("ed-live", true, "window"), waitFor("the share") { shares.firstOrNull() })
        TestDialogManager.setTestDialog { throw AssertionError("asked again") }
        try {
            sessions.shareWindow(true)
            waitFor("the second share") { shares.getOrNull(1) }
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        val stopAsked = mutableListOf<String>()
        TestDialogManager.setTestDialog { message ->
            stopAsked += message
            Messages.YES
        }
        try {
            sessions.shareWindow(false)
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        assertEquals(listOf(Glue.stopSharingQuestion(null)), stopAsked)
        assertEquals(ShareRunParams(null, false, "window"), waitFor("the stop") { shares.getOrNull(2) })
    }

    /** A run whose workers have not said yet how it stands on the instance is warned of too, before it is shared. */
    fun testARunNotHeardOfYetIsWarnedOfBeforeItIsShared() {
        hear(running("ed-quiet"))
        val asked = mutableListOf<String>()
        TestDialogManager.setTestDialog { message ->
            asked += message
            Messages.CANCEL
        }
        try {
            myFixture.testAction(ActionManager.getInstance().getAction("Piwi.ShareRunLive"))
        } finally {
            TestDialogManager.setTestDialog(TestDialog.DEFAULT)
        }
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(listOf(Glue.shareLiveWarning(null)), asked)
        assertTrue(shares.isEmpty())
    }

    /** A failure the IDE holds: its own icon and words, Resume alone among the controls, then the code actions. */
    fun testAFailureIsAStopOfItsOwn() {
        val file = file("tests/coupon.spec.ts", coupon)
        hear(taking("ed-8", file, 5, "2026-10-25T10:00:08.000Z", "failure", "Failed: Timed out 5000ms waiting for getByRole('button', { name: 'Apply' })"))
        val shown = sessions.shown()
        val renderer = shown.inlays.single().renderer as StopInlay
        assertEquals("Held at its failure · Timed out 5000ms waiting for getByRole('button', { name: 'Apply' }) · attempt 2", renderer.text)
        assertEquals(listOf(Glue.StopControl.RESUME, Glue.WriteCode), renderer.links)
        assertEquals(AllIcons.RunConfigurations.TestError, shown.highlighters.single().gutterIconRenderer!!.icon)
        val statusBar = PiwiStatusBarWidget(project)
        com.intellij.openapi.util.Disposer.register(testRootDisposable, statusBar)
        sessions.lineChanged(RunLine("Piwi: held at its failure · coupon.spec.ts:6", "held"))
        statusBar.update()
        assertEquals("Piwi: held at its failure · coupon.spec.ts:6", (statusBar.component as javax.swing.JLabel).text)
        assertSame(PiwiIcons.FAILED, (statusBar.component as javax.swing.JLabel).icon)
    }

    /**
     * The code a stop made is written in one command: the import line and the block above the stopped statement, which
     * the mark follows; one undo takes both away. Code placed in another version of the text is not written, and a file
     * no editor shows is opened first.
     */
    fun testTheCodeAStopMadeIsWrittenInOneCommand() {
        val file = file("tests/coupon.spec.ts", coupon)
        val since = "2026-10-25T10:00:09.000Z"
        hear(taking("ed-9", file, 4, since))
        myFixture.openFileInEditor(file)
        val document = myFixture.editor.document
        val at = { line: Int, newText: String -> FileEdit(EditRange(EditPosition(line, 0), EditPosition(line, 0)), newText) }
        val block = "  await expect(page.getByTestId('total')).toHaveText('Total €72.00');"
        val code = StopCode(
            "ed-9", 0, since, "assert", uri(file), (document as DocumentEx).modificationSequence, 4, block,
            listOf(at(1, "import { expect } from '@playwright/test';\n"), at(4, "$block\n")),
            "Piwi wrote the check above coupon.spec.ts:5.", emptyList(),
        )
        sessions.write(code.copy(version = code.version!! + 1))
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(coupon, document.text)
        sessions.write(code)
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        val lines = document.text.lines()
        assertEquals("import { expect } from '@playwright/test';", lines[1])
        assertEquals(block, lines[5])
        assertEquals("  await page.getByLabel('Coupon code').fill('MORNING10');", lines[6])
        assertEquals(6, sessions.stops().single().stop.line)
        UndoManager.getInstance(project).undo(TextEditorProvider.getInstance().getTextEditor(myFixture.editor))
        assertEquals(coupon, document.text)
        assertEquals(4, sessions.stops().single().stop.line)

        // No editor shows the file: it is opened, then written once the service has it, however long that takes.
        FileDocumentManager.getInstance().saveDocument(document)
        FileEditorManagerEx.getInstanceEx(project).closeAllFiles()
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        version = { null }
        sessions.write(code.copy(version = null))
        val waited = System.currentTimeMillis() + 800
        while (System.currentTimeMillis() < waited) {
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            Thread.sleep(20)
        }
        assertTrue(FileEditorManager.getInstance(project).isFileOpen(file))
        assertFalse(document.text.contains(block))
        version = { (it as DocumentEx).modificationSequence }
        waitFor("the code written in the file opened") { document.text.takeIf { it.contains(block) } }
    }

    /**
     * While a test is stopped, the end of the caret's line in its file says how many elements the locator there
     * matches, asked once the caret settled; a line without a locator says nothing, and the count goes with the stop.
     */
    fun testTheLocatorAtTheCaretIsCountedOnTheStoppedPage() {
        val file = file("tests/coupon.spec.ts", coupon)
        val since = "2026-10-25T10:00:10.000Z"
        count = { params ->
            when (params.line) {
                4 -> LocatorAtCaretResult(true, "2 elements match.", "getByLabel('Coupon code')", 2)
                5 -> LocatorAtCaretResult(false, "The test is stopped on page: Piwi counts a locator that starts from page.", "getByRole('button')", null)
                else -> LocatorAtCaretResult(false, "No locator on this line.", null, null)
            }
        }
        hear(taking("ed-10", file, 4, since))
        assertEquals("Piwi: 2 matches", waitFor("the count") { sessions.shown().caretCount })
        assertEquals(LocatorAtCaretParams("ed-10", 0, since, uri(file), 4), counted.first())
        val editor = FileEditorManager.getInstance(project).selectedTextEditor!!
        editor.caretModel.moveToOffset(editor.document.getLineStartOffset(3))
        waitFor("the line without a locator asked") { counted.find { it.line == 3 } }
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertNull(sessions.shown().caretCount)
        editor.caretModel.moveToOffset(editor.document.getLineStartOffset(5))
        assertEquals("Piwi: The test is stopped on page: Piwi counts a locator that starts from page.", waitFor("the refusal") { sessions.shown().caretCount })
        val asked = counted.size
        hear(running("ed-10"))
        assertNull(sessions.shown().caretCount)
        Thread.sleep(300)
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(asked, counted.size)
    }

    /** While a run is live, its controls go first among the actions a keymap gives their key; without one, none do. */
    fun testTheRunControlsGoFirstAmongTheActionsOfTheirKeyWhileARunIsLive() {
        val promoter = ActionPromoter.EP_NAME.extensionList.filterIsInstance<PiwiRunActionPromoter>().single()
        val other = object : AnAction("Debug") {
            override fun actionPerformed(e: AnActionEvent) {}
        }
        val resume = ActionManager.getInstance().getAction("Piwi.ResumeRun")
        val context = SimpleDataContext.getProjectContext(project)
        assertEquals(emptyList<AnAction>(), promoter.promote(listOf(other, resume), context))
        hear(running("ed-5"))
        assertEquals(listOf(resume), promoter.promote(listOf(other, resume), context))
        assertEquals(emptyList<AnAction>(), promoter.promote(listOf(other, resume), com.intellij.openapi.actionSystem.DataContext.EMPTY_CONTEXT))
    }

    /**
     * From the keyboard, the controls answering a stop give way only to a suspended debug session, the only kind the
     * debugger's resume and step keys act on, so they still answer a Piwi stop while the backend runs under the
     * debugger; Pause gives way to a running session and Stop to any. Pause is on the debugger's Pause key, and Resume's key stays
     * Piwi's for a moment after an answer, doing nothing without a stop.
     */
    fun testTheRunKeysGiveWayOnlyWhereTheDebuggerTakesThem() {
        val actions = ActionManager.getInstance()
        val running = debugSession(suspended = false)
        val paused = debugSession(suspended = true)
        for (id in listOf("Piwi.ResumeRun", "Piwi.StepRun", "Piwi.RunToCaret", "Piwi.FinishRun")) {
            val control = actions.getAction(id) as RunControlAction
            assertFalse(id, control.givesWayTo(emptyList()))
            assertFalse(id, control.givesWayTo(listOf(running)))
            assertTrue(id, control.givesWayTo(listOf(running, paused)))
        }
        val pause = actions.getAction("Piwi.PauseRun") as RunControlAction
        assertFalse(pause.givesWayTo(emptyList()))
        assertTrue(pause.givesWayTo(listOf(running, paused)))
        assertFalse("the debugger's Pause acts on no suspended session", pause.givesWayTo(listOf(paused)))
        val stop = actions.getAction("Piwi.StopRun") as RunControlAction
        assertFalse(stop.givesWayTo(emptyList()))
        assertTrue(stop.givesWayTo(listOf(paused)))
        assertEquals("Pause", ActionManagerEx.getInstanceEx().getActionBinding("Piwi.PauseRun"))
        assertEquals("Resume", ActionManagerEx.getInstanceEx().getActionBinding("Piwi.ResumeRun"))

        val file = file("tests/pages/checkout.page.ts", page)
        hear(stopped("ed-1", file, 3, bar = true, since = "2026-10-25T10:00:00.000Z"))
        val resume = actions.getAction("Piwi.ResumeRun")
        fun fromKey(): Boolean {
            val event = AnActionEvent.createFromDataContext(ActionPlaces.KEYBOARD_SHORTCUT, null, SimpleDataContext.getProjectContext(project))
            resume.update(event)
            return event.presentation.isEnabled
        }
        assertTrue(fromKey())
        sessions.answer(sessions.stops().single(), "resume")
        assertEquals("resume", waitFor("Resume") { controls.firstOrNull() }.action)
        hear(running("ed-1"))
        assertTrue(sessions.answeredLately())
        assertTrue(fromKey())
        assertFalse(sessions.answeredLately(System.currentTimeMillis() + Glue.RESUMED_MILLIS))
        val sent = controls.size
        resume.actionPerformed(AnActionEvent.createFromDataContext(ActionPlaces.KEYBOARD_SHORTCUT, null, SimpleDataContext.getProjectContext(project)))
        Thread.sleep(200)
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertEquals(sent, controls.size)
    }

    fun testTheRunMenusControlsShowWhileARunIsLiveAndTheEditorsWhileATestIsStopped() {
        val actions = ActionManager.getInstance()
        fun shown(id: String, place: String): Boolean {
            val event = AnActionEvent.createFromDataContext(place, null, SimpleDataContext.getProjectContext(project))
            actions.getAction(id).update(event)
            return event.presentation.isVisible
        }
        assertFalse(shown("Piwi.RunMenu", ActionPlaces.MAIN_MENU))
        assertFalse(shown("Piwi.EditorRunControl", ActionPlaces.EDITOR_POPUP))
        hear(running("ed-1"))
        assertTrue(shown("Piwi.RunMenu", ActionPlaces.MAIN_MENU))
        assertFalse(shown("Piwi.EditorRunControl", ActionPlaces.EDITOR_POPUP))
        val file = file("tests/pages/checkout.page.ts", page)
        hear(stopped("ed-1", file, 3, bar = true, since = "2026-10-25T10:00:00.000Z"))
        assertTrue(shown("Piwi.EditorRunControl", ActionPlaces.EDITOR_POPUP))
    }

    fun testARunTabsControlsActOnItsRunAlone() {
        val file = file("tests/pages/checkout.page.ts", page)
        hear(stopped("ed-1", file, 3, bar = true, since = "2026-10-25T10:00:00.000Z"))
        val resume = registeredWith("Piwi.ResumeRun") { it.add(PiwiRunSessions.RUN, "ed-2") }!!
        resume.actionPerformed(AnActionEvent.createFromDataContext("PiwiRunTab", null, SimpleDataContext.getProjectContext(project)))
        Thread.sleep(200)
        PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        assertTrue(controls.isEmpty())
        val own = registeredWith("Piwi.ResumeRun") { it.add(PiwiRunSessions.RUN, "ed-1") }!!
        own.actionPerformed(AnActionEvent.createFromDataContext("PiwiRunTab", null, SimpleDataContext.getProjectContext(project)))
        assertEquals("resume", waitFor("Resume") { controls.firstOrNull() }.action)
    }

    /** A debug session, suspended or running, standing for the debugger's of another process. */
    private fun debugSession(suspended: Boolean): XDebugSession =
        Proxy.newProxyInstance(XDebugSession::class.java.classLoader, arrayOf(XDebugSession::class.java)) { _, method, _ ->
            when (method.name) {
                "isSuspended" -> suspended
                "toString" -> "debug session"
                else -> null
            }
        } as XDebugSession

    /**
     * A run in the IDE's Playwright runner is followed by its configuration: its first run, a Rerun and a Rerun Failed
     * Tests of it tell the service they started, end with Stop and tell the service they ended.
     */
    fun testTheRunnersRunsOfAConfigurationPiwiMadeAreFollowed() {
        assertTrue(PlaywrightRunnerGate.available())
        val settings = PlaywrightRunnerLauncher.configure(project, base.path, listOf("tests/a.spec.ts:3"), mapOf("PIWI_ORIGIN_REF" to "ed-6"))!!
        sessions.followRunner(settings.configuration, "ed-6")
        val executor = DefaultRunExecutor.getRunExecutorInstance()
        val first = ExecutionEnvironmentBuilder.createOrNull(executor, settings)!!.build()
        val failedOnly = object : RunProfile {
            override fun getState(executor: com.intellij.execution.Executor, environment: com.intellij.execution.runners.ExecutionEnvironment) = null

            override fun getName() = "Rerun failed tests"

            override fun getIcon() = null
        }
        val rerunFailed = ExecutionEnvironmentBuilder(first).runProfile(failedOnly).build()
        val events = project.messageBus.syncPublisher(ExecutionManager.EXECUTION_TOPIC)
        for ((env, exit) in listOf(first to 1, rerunFailed to 0)) {
            val process = NopProcessHandler().apply { startNotify() }
            events.processStarted(executor.id, env, process)
            assertTrue(sessions.stopRun("ed-6"))
            assertTrue(process.isProcessTerminating || process.isProcessTerminated)
            events.processTerminated(executor.id, env, process, exit)
            waitFor("the end told") { ended.find { it.exitCode == exit } }
        }
        assertEquals(listOf(CommandEndedParams("ed-6", 1), CommandEndedParams("ed-6", 0)), ended.toList())
        // Each listed as starting as its process started, as a run of the console is.
        waitFor("the starts told") { commandsStarted.takeIf { it.size == 2 } }
        assertEquals(listOf("ed-6", "ed-6"), commandsStarted.map { it.ref })
        // Another configuration's run is none of Piwi's.
        val other = PlaywrightRunnerLauncher.configure(project, base.path, listOf("tests/b.spec.ts"), emptyMap())!!
        events.processStarted(executor.id, ExecutionEnvironmentBuilder.createOrNull(executor, other)!!.build(), NopProcessHandler())
        assertFalse(sessions.stopRun("ed-6"))
    }

    /**
     * The end the next run of a pick waits for: done as the run's process ends, after the rerun when the Run tool
     * window's Rerun starts it again under its ref, and as the IDE's runner does not start a run.
     */
    fun testTheNextRunOfAPickWaitsForTheRunsEndItsRerunIncluded() {
        assertTrue("a run not started is not waited for", sessions.untilEnded("ed-none").isDone)
        sessions.started("ed-turn", emptyList(), takes = false)
        val first = sessions.untilEnded("ed-turn")
        assertFalse(first.isDone)
        assertFalse(sessions.hasProcess("ed-turn"))
        val process = NopProcessHandler().apply { startNotify() }
        sessions.track("ed-turn", process)
        assertTrue(sessions.hasProcess("ed-turn"))
        sessions.restarting("ed-turn")
        process.destroyProcess()
        waitFor("the first process's end") { first.takeIf { it.isDone } }
        val rerun = sessions.untilEnded("ed-turn")
        assertFalse("the rerun is waited for", rerun.isDone)
        val again = NopProcessHandler().apply { startNotify() }
        sessions.track("ed-turn", again)
        again.destroyProcess()
        waitFor("the rerun's end") { rerun.takeIf { it.isDone } }
        assertTrue(sessions.untilEnded("ed-turn").isDone)
        // A process that ended before it was tracked ends the run at once.
        sessions.started("ed-quick", emptyList(), takes = false)
        val quick = NopProcessHandler().apply {
            startNotify()
            destroyProcess()
        }
        waitFor("the quick process's end") { quick.takeIf { it.isProcessTerminated } }
        sessions.track("ed-quick", quick)
        assertTrue(sessions.untilEnded("ed-quick").isDone)
        // A rerun under the ref, which no Rerun of the console announced (the IDE's runner's): its end is waited for.
        val runnerRerun = NopProcessHandler().apply { startNotify() }
        sessions.track("ed-turn", runnerRerun)
        val third = sessions.untilEnded("ed-turn")
        assertFalse(third.isDone)
        runnerRerun.destroyProcess()
        waitFor("the runner's rerun's end") { third.takeIf { it.isDone } }
        // A run of the IDE's runner that never starts ends there.
        assertTrue(PlaywrightRunnerGate.available())
        val settings = PlaywrightRunnerLauncher.configure(project, base.path, listOf("tests/a.spec.ts:3"), mapOf("PIWI_ORIGIN_REF" to "ed-unstarted"))!!
        sessions.followRunner(settings.configuration, "ed-unstarted")
        sessions.started("ed-unstarted", emptyList(), takes = false)
        val executor = DefaultRunExecutor.getRunExecutorInstance()
        project.messageBus.syncPublisher(ExecutionManager.EXECUTION_TOPIC)
            .processNotStarted(executor.id, ExecutionEnvironmentBuilder.createOrNull(executor, settings)!!.build())
        assertTrue(sessions.untilEnded("ed-unstarted").isDone)
    }

    /** A stop no pause bar shows has its page in the Piwi tool window's Paused page tab, until the run ends. */
    fun testAHeadlessStopShowsItsPage() {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        try {
            val jpeg = ByteArrayOutputStream().also { ImageIO.write(BufferedImage(4, 3, BufferedImage.TYPE_INT_RGB), "jpg", it) }
            image = PausedImage("image/jpeg", Base64.getEncoder().encodeToString(jpeg.toByteArray()))
            // A file the IDE has not read yet: the page shows at once, and the mark once the file is found on disk.
            val io = File(base, "tests/pages/unread.page.ts").apply {
                parentFile.mkdirs()
                writeText(page)
            }
            val unread = RunStop("pause", "Click getByRole('button', { name: 'Pay now' })", io.toPath().toUri().toString(), 3, 4, null, false, "2026-10-25T10:00:01.000Z")
            hear(RunSession("ed-2", base.path, listOf(RunWorker(0, 0, "stopped", test(retry = 1), unread))))
            val shown = waitFor("the paused page") { sessions.shown().takeIf { it.pageImage != null } }
            waitFor("the mark in the file found on disk") { sessions.shown().highlighters.singleOrNull() }
            assertEquals(PausedPageParams("ed-2", 0), pages.single())
            assertEquals("Paused · Click getByRole('button', { name: 'Pay now' }) · attempt 2 · unread.page.ts:4", shown.pageCaption)
            assertEquals(4, shown.pageImage!!.width)
            // One page per worker: the tab is named after the stop's worker, and holds the stopped line's row.
            assertEquals("Worker 1", window.contentManager.selectedContent?.displayName)
            assertEquals(listOf("Resume", "Step", "Finish"), shown.pageControls)
            hear(RunSession("ed-2", ended = true))
            assertEquals("The run ended.", sessions.shown().pageCaption)
            assertNull(sessions.shown().pageImage)
            // The tab closes, and the next stop opens it again.
            assertEquals(emptyList<String>(), sessions.shown().pageControls)
            val tab = window.contentManager.findContent("Worker 1")
            assertTrue(tab.isCloseable)
            window.contentManager.removeContent(tab, true)
            assertNull(window.contentManager.findContent("Worker 1"))
            hear(RunSession("ed-3", base.path, listOf(RunWorker(0, 0, "stopped", test(retry = 1), unread.copy(since = "2026-10-25T10:00:02.000Z")))))
            waitFor("the paused page again") { window.contentManager.findContent("Worker 1") }
        } finally {
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
        }
    }

    /**
     * The Worker tab offers Interact at a stop of its slot that takes input, once its watch is accepted, as the Paused
     * page tab does, with the stop's controls; not while the worker runs, nor at a stop that takes none.
     */
    /**
     * One page per worker: once the Worker tab's watch of a slot is accepted, it takes the slot's headless stop from the
     * Paused page tab, which closes; Watch off gives the stop back to the Paused page tab.
     */
    fun testTheWorkerTabTakesItsSlotsStopFromThePausedPageAndGivesItBackAsWatchGoesOff() {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        sessions.inSight = { true }
        try {
            val spec = file("tests/coupon.spec.ts", coupon)
            val stop = RunStop("pause", "Click getByRole('button', { name: 'Apply' })", uri(spec), 5, 4, null, false, "2026-10-25T10:00:11.000Z")
            hear(RunSession("ed-12", base.path, listOf(RunWorker(0, 0, "stopped", test(), stop, watchable = true))))
            waitFor("the paused page") { sessions.shown().pageTab }
            sessions.showWorker("ed-12", 0)
            waitFor("the watch") { lanes.lastOrNull()?.takeIf { it.ref == "ed-12" && it.on } }
            waitFor("the stop taken") { sessions.shown().takeIf { it.pageTab == null } }
            assertEquals(listOf("Resume", "Step", "Finish"), sessions.shown().workerControls)
            val worker = window.contentManager.findContent("Worker 1").component as PausedPagePanel
            UIUtil.findComponentsOfType(worker, JToggleButton::class.java).single { it.text == "Watch" }.doClick()
            waitFor("the stop given back") { sessions.shown().pageTab }
        } finally {
            sessions.inSight = { it.isShowing }
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        }
    }

    fun testTheWorkerTabOffersInteractAtAStopThatTakesInput() {
        val spec = file("tests/coupon.spec.ts", coupon)
        hear(RunSession("ed-8", base.path, listOf(RunWorker(0, 0, "running", test(), watchable = true))))
        watched("ed-8", 0) { window ->
            assertFalse(sessions.shown().workerInteract)
            assertEquals(emptyList<String>(), sessions.shown().workerControls)
            val input = listOf("view", "input")
            val stop = RunStop("pause", "Click getByRole('button', { name: 'Apply' })", uri(spec), 5, 4, null, false, "2026-10-25T10:00:09.000Z")
            hear(RunSession("ed-8", base.path, listOf(RunWorker(0, 0, "stopped", test(), stop, watchable = true, takes = input))))
            assertTrue(sessions.shown().workerInteract)
            assertEquals(listOf("Resume", "Step", "Finish"), sessions.shown().workerControls)
            val panel = window.contentManager.findContent("Worker 1").component as PausedPagePanel
            val interact = UIUtil.findComponentsOfType(panel, JToggleButton::class.java).single { it.text == "Interact" }
            interact.doClick()
            assertTrue(panel.interacting)
            // Carried to the slot's next stop that takes input, Interact is on for it: going off gives that one back.
            val next = stop.copy(since = "2026-10-25T10:00:10.000Z")
            hear(RunSession("ed-8", base.path, listOf(RunWorker(0, 0, "stopped", test(), next, watchable = true, takes = input))))
            assertTrue(panel.interacting)
            interact.doClick()
            assertEquals(DriveStopParams("ed-8", 0, next.since!!, false), waitFor("the next stop given back") { drives.lastOrNull() })
            // At a stop that takes none, it goes off, giving back the stop it was on for, and is offered no more.
            interact.doClick()
            hear(RunSession("ed-8", base.path, listOf(RunWorker(0, 0, "stopped", test(), stop.copy(since = "2026-10-25T10:00:11.000Z"), watchable = true))))
            assertFalse(panel.interacting)
            assertFalse(sessions.shown().workerInteract)
            waitFor("the stop given back again") { drives.takeIf { it.size == 2 } }
            assertEquals(DriveStopParams("ed-8", 0, next.since!!, false), drives.last())
        }
    }

    /**
     * The Worker tab lists its slot's pages once its watch is accepted, while its test has more than one open: a press
     * asks the service for the page, Interact going off, and the page the session says the view pins is pressed, Interact
     * not offered until Follow the test.
     */
    fun testTheWorkerTabListsItsSlotsPagesAndPinsOne() {
        val spec = file("tests/coupon.spec.ts", coupon)
        val open = listOf(
            RunLanePage("p1", "https://shop.test/cart", 1280, 720, true, "shop.test/cart", "1280×720"),
            RunLanePage("p2", "https://pay.test/", null, null, false, "pay.test", null),
        )
        val stop = RunStop("pause", "Click getByRole('button', { name: 'Apply' })", uri(spec), 5, 4, null, false, "2026-10-25T10:00:13.000Z")
        val input = listOf("view", "input")
        fun at(pinned: String? = null, pages: List<RunLanePage> = open) =
            RunSession("ed-13", base.path, listOf(RunWorker(0, 0, "stopped", test(), stop, watchable = true, takes = input, pages = pages, pinned = pinned)))
        hear(at())
        watched("ed-13", 0) { window ->
            val panel = window.contentManager.findContent("Worker 1").component as PausedPagePanel
            assertEquals(
                listOf("Follow the test" to true, "the test shows this page: shop.test/cart 1280×720" to false, "pay.test" to false),
                sessions.shown().workerPages,
            )
            val buttons = { UIUtil.findComponentsOfType(panel, JToggleButton::class.java) }
            buttons().single { it.text == "Interact" }.doClick()
            assertTrue(panel.interacting)
            buttons().single { it.accessibleContext.accessibleName == "pay.test" }.doClick()
            assertFalse(panel.interacting)
            assertEquals(LanePinParams("ed-13", 0, "p2"), waitFor("the pin asked") { pins.lastOrNull() })
            hear(at(pinned = "p2"))
            assertEquals(listOf(false, false, true), sessions.shown().workerPages.map { it.second })
            assertFalse(sessions.shown().workerInteract)
            buttons().single { it.accessibleContext.accessibleName == "Follow the test" }.doClick()
            assertEquals(LanePinParams("ed-13", 0, null), waitFor("the test followed again") { pins.takeIf { it.size == 2 }?.last() })
            hear(at())
            assertTrue(sessions.shown().workerInteract)
            // One page open and none pinned: no row.
            hear(at(pages = open.take(1)))
            assertEquals(emptyList<Pair<String, Boolean>>(), sessions.shown().workerPages)
        }
    }

    /**
     * Watch a worker's test opens the Worker tab on a worker whose reporter shows its running test, its caption following
     * the worker through its stop and the run's end; a headless stop of its worker out of sight opens the Paused page
     * tab, selected while the tool window does not show, and the run's end turns Watch off.
     */
    fun testAWorkersTestIsWatchedInTheWorkerTab() {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        try {
            val spec = file("tests/coupon.spec.ts", coupon)
            hear(RunSession("ed-7", base.path, listOf(RunWorker(0, 1, "running", test(), watchable = true))))
            assertEquals(listOf("Worker 2 · running pays"), Glue.watchableWorkers(sessions.sessions).map { it.label })
            sessions.showWorker("ed-7", 1)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertEquals("Worker 2", window.contentManager.selectedContent?.displayName)
            assertEquals("Worker 2 · Running · pays", sessions.shown().workerCaption)
            assertTrue(sessions.shown().workerWatch)
            val stop = RunStop("pause", "Click getByRole('button', { name: 'Apply' })", uri(spec), 5, 4, null, false, "2026-10-25T10:00:07.000Z")
            hear(RunSession("ed-7", base.path, listOf(RunWorker(0, 1, "stopped", test(), stop, watchable = true))))
            assertEquals("Worker 2 · Paused · Click getByRole('button', { name: 'Apply' }) · coupon.spec.ts:6", sessions.shown().workerCaption)
            // Out of sight, the Worker tab shows the stop with the stopped line's row, and the Paused page tab, named
            // after the worker too, takes it, selected while the tool window does not show. The Worker tab in sight
            // keeps its place (`Glue.selectsPausedPage`, checked by `GlueTest`).
            assertEquals(listOf("Resume", "Step", "Finish"), sessions.shown().workerControls)
            waitFor("the paused page asked") { pages.lastOrNull()?.takeIf { it.ref == "ed-7" } }
            assertEquals("Worker 2", sessions.shown().pageTab)
            assertFalse(window.isVisible)
            assertEquals("Worker 2", sessions.shown().selectedTab)
            hear(RunSession("ed-7", ended = true))
            assertEquals("Worker 2 · the run ended.", sessions.shown().workerCaption)
            assertFalse(sessions.shown().workerWatch)
        } finally {
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
        }
    }

    /**
     * Open the trace so far shows in the Worker tab while its slot's worker runs a test whose reporter answers trace
     * asks, asks the service for the tab's slot, and goes as the test ends.
     */
    fun testOpenTheTraceSoFarAsksForTheWorkerTabsSlot() {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        try {
            hear(RunSession("ed-7", base.path, listOf(RunWorker(0, 1, "running", test(), watchable = true))))
            sessions.showWorker("ed-7", 1)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            // An older reporter answers no trace ask: the tab offers none.
            assertNull(sessions.shown().workerTrace)
            hear(RunSession("ed-7", base.path, listOf(RunWorker(0, 1, "running", test(), watchable = true, traces = true))))
            assertEquals(true, sessions.shown().workerTrace)
            sessions.openTrace()
            assertEquals(OpenTraceParams("ed-7", 1), waitFor("the trace asked") { traces.singleOrNull() })
            waitFor("the button back on") { sessions.shown().workerTrace?.takeIf { it } }
            hear(RunSession("ed-7", base.path, listOf(RunWorker(0, 1, "between", null, watchable = true, traces = true))))
            assertNull(sessions.shown().workerTrace)
        } finally {
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
        }
    }

    /**
     * Each slot's Open the trace so far waits for its own ask alone: while worker 1's ask waits, worker 2's tab offers it
     * and asks for worker 2, and worker 1's answer, come while worker 2 shows, says which worker it is for.
     */
    fun testOpenTheTraceSoFarWaitsForEachSlotsOwnAskAndNamesTheWorkerOfALateAnswer() {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        val said = CopyOnWriteArrayList<String>()
        project.messageBus.connect(testRootDisposable).subscribe(
            com.intellij.notification.Notifications.TOPIC,
            object : com.intellij.notification.Notifications {
                override fun notify(notification: com.intellij.notification.Notification) {
                    said += com.intellij.openapi.util.text.StringUtil.unescapeXmlEntities(notification.content)
                }
            },
        )
        val gate = java.util.concurrent.CountDownLatch(1)
        traceGates[0] = gate
        try {
            val workers = listOf(
                RunWorker(0, 0, "running", test(), watchable = true, traces = true),
                RunWorker(1, 1, "running", test(), watchable = true, traces = true),
            )
            hear(RunSession("ed-7", base.path, workers))
            sessions.showWorker("ed-7", 0)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            sessions.openTrace()
            assertEquals(OpenTraceParams("ed-7", 0), waitFor("worker 1's ask") { traces.singleOrNull() })
            assertEquals(false, sessions.shown().workerTrace)
            // A second press on worker 1 while its ask waits sends nothing.
            sessions.openTrace()
            // Worker 2 shown: its button takes a press while worker 1's ask waits, and asks for worker 2.
            sessions.showWorker("ed-7", 1)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertEquals(true, sessions.shown().workerTrace)
            sessions.openTrace()
            assertEquals(OpenTraceParams("ed-7", 1), waitFor("worker 2's ask") { traces.getOrNull(1) })
            val opened = "Playwright's trace viewer opened on the trace so far."
            assertEquals(opened, waitFor("worker 2's answer") { said.firstOrNull() })
            assertEquals(true, waitFor("worker 2's button back on") { sessions.shown().workerTrace?.takeIf { it } })
            // Worker 1's answer comes while worker 2 shows: it names worker 1.
            gate.countDown()
            assertEquals("Worker 1: $opened", waitFor("worker 1's answer") { said.getOrNull(1) })
            assertEquals(2, traces.size)
            assertEquals(true, sessions.shown().workerTrace)
        } finally {
            gate.countDown()
            traceGates.clear()
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
        }
    }

    /**
     * A click on the image of a headless stop whose worker takes `pick-at` picks the element under it: the point in CSS
     * pixels of the page's viewport, the answer under the caption; an older reporter's image offers no pick.
     */
    fun testAClickOnAHeadlessStopsImagePicksThere() {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        try {
            // An image taken at a device scale factor of 2: 2560 by 1600 pixels of a 1280 by 800 viewport.
            val jpeg = ByteArrayOutputStream().also { ImageIO.write(BufferedImage(2560, 1600, BufferedImage.TYPE_INT_RGB), "jpg", it) }
            image = PausedImage("image/jpeg", Base64.getEncoder().encodeToString(jpeg.toByteArray()), 1280, 800)
            val pageObject = file("tests/pages/pick.page.ts", page)
            val since = "2026-10-27T10:00:01.000Z"
            val stop = RunStop("pause", "Click getByRole('button', { name: 'Pay now' })", uri(pageObject), 3, 4, null, false, since)
            hear(RunSession("ed-7", base.path, listOf(RunWorker(0, 0, "stopped", test(retry = 1), stop, takes = listOf("pick", "view", "input", "pick-at")))))
            val shown = waitFor("the paused page") { sessions.shown().takeIf { it.pageImage != null } }
            assertTrue(shown.pagePicks)
            assertNull(shown.pageNote)
            // A click outside the image picks nothing.
            sessions.clickPage(2600, 10)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertEquals(emptyList<PickAtParams>(), picks)
            sessions.clickPage(1300, 400)
            val note = waitFor("the pick's answer") { sessions.shown().pageNote?.takeIf { it != "Picking the element under the click…" } }
            assertEquals(listOf(PickAtParams("ed-7", 0, since, 650, 200)), picks)
            assertEquals(picked.message, note)
            // A refusal is said the same way.
            picked = PickAtResult(false, "No element there: pick an element of the page, not its background.", null)
            sessions.clickPage(10, 10)
            assertEquals(picked.message, waitFor("the refusal") { sessions.shown().pageNote?.takeIf { it.startsWith("No element") } })
            assertEquals(PickAtParams("ed-7", 0, since, 5, 5), picks.last())
            hear(RunSession("ed-7", ended = true))
            assertFalse(sessions.shown().pagePicks)

            // A reporter that does not take `pick-at`: the image alone, no hint, a click asks nothing.
            hear(RunSession("ed-8", base.path, listOf(RunWorker(0, 0, "stopped", test(), stop.copy(since = "2026-10-27T10:00:02.000Z"), takes = listOf("pick")))))
            waitFor("the older reporter's page") { sessions.shown().takeIf { it.pageImage != null } }
            assertFalse(sessions.shown().pagePicks)
            sessions.clickPage(1300, 400)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertEquals(2, picks.size)
            hear(RunSession("ed-8", ended = true))
        } finally {
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
        }
    }

    /**
     * Interact on the Paused page tab only routes the input, and going off gives back the stop it was last on for: with
     * Escape, at another slot's stop and at the run's end. It stays selected for the next stop of the same worker slot
     * while Watch stays on, and a rerun under the same ref starts with it off.
     */
    fun testInteractTakesNoStopAndGivesItBackAsItGoesOff() {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        try {
            val jpeg = ByteArrayOutputStream().also { ImageIO.write(BufferedImage(1280, 800, BufferedImage.TYPE_INT_RGB), "jpg", it) }
            image = PausedImage("image/jpeg", Base64.getEncoder().encodeToString(jpeg.toByteArray()), 1280, 800)
            val pageObject = file("tests/pages/drive.page.ts", page)
            val live = listOf("view", "input", "pick-at")
            fun at(since: String, line: Int = 3) = RunStop("pause", "Click getByRole('button', { name: 'Pay now' })", uri(pageObject), line, 4, null, false, since)
            val first = "2026-10-28T10:00:01.000Z"
            hear(RunSession("ed-9", base.path, listOf(RunWorker(0, 0, "stopped", test(), at(first), takes = live))))
            waitFor("the paused page") { sessions.shown().takeIf { it.pageImage != null } }
            val panel = window.contentManager.findContent("Worker 1").component as PausedPagePanel
            val interact = UIUtil.findComponentsOfType(panel, JToggleButton::class.java).single { it.text == "Interact" }
            // A tool window out of sight watches no page: Watch on and the watch accepted are played here.
            panel.liveWanted = true
            panel.watching(true)
            interact.doClick()
            assertTrue(panel.interacting)
            // The worker goes on and stops again: Interact stays selected, unusable until the next watch is accepted.
            hear(RunSession("ed-9", base.path, listOf(RunWorker(0, 0, "running", test()))))
            val second = "2026-10-28T10:00:02.000Z"
            hear(RunSession("ed-9", base.path, listOf(RunWorker(0, 0, "stopped", test(), at(second, 4), takes = live))))
            waitFor("the next stop's page") { sessions.shown().takeIf { it.pageImage != null && it.pageCaption?.contains("drive.page.ts:5") == true } }
            assertTrue(panel.interacting)
            assertFalse(interact.isEnabled)
            // Escape, once watched, gives the stop back and turns Interact off.
            panel.watching(true)
            val picture = UIUtil.findComponentsOfType(panel, JLabel::class.java).single { it.icon is ImageIcon }
            picture.keyListeners.forEach { it.keyPressed(KeyEvent(picture, KeyEvent.KEY_PRESSED, 1L, 0, KeyEvent.VK_ESCAPE, KeyEvent.CHAR_UNDEFINED)) }
            assertFalse(panel.interacting)
            assertEquals(DriveStopParams("ed-9", 0, second, false), waitFor("Escape giving the stop back") { drives.firstOrNull() })
            // Another slot's stop turns it off, giving back the stop it was on for.
            interact.doClick()
            val third = "2026-10-28T10:00:03.000Z"
            hear(RunSession("ed-9", base.path, listOf(RunWorker(0, 0, "running", test()), RunWorker(1, 1, "stopped", test(), at(third), takes = live))))
            waitFor("the other slot's page") { pages.lastOrNull()?.takeIf { it.worker == 1 } }
            assertFalse(panel.interacting)
            assertEquals(DriveStopParams("ed-9", 0, second, false), waitFor("the other slot's stop giving it back") { drives.getOrNull(1) })
            // The run ends with Interact on: it goes off, giving its stop back.
            panel.watching(true)
            interact.doClick()
            hear(RunSession("ed-9", ended = true))
            assertFalse(panel.interacting)
            assertEquals(DriveStopParams("ed-9", 1, third, false), waitFor("the run's end giving the stop back") { drives.getOrNull(2) })
            // A rerun under the same ref, at the same slot with Watch on, starts with Interact off.
            val fourth = "2026-10-28T10:00:04.000Z"
            hear(RunSession("ed-9", base.path, listOf(RunWorker(1, 1, "stopped", test(), at(fourth), takes = live))))
            waitFor("the rerun's page") { sessions.shown().takeIf { it.pageImage != null && it.pageCaption?.contains("drive.page.ts:4") == true } }
            assertTrue(panel.liveWanted)
            panel.watching(true)
            assertFalse(panel.interacting)
            hear(RunSession("ed-9", ended = true))
            // Interact turned on took no stop: every request sent gave one back.
            assertEquals(3, drives.size)
            assertTrue(drives.none { it.on })
        } finally {
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
        }
    }

    /**
     * The stop Interact goes off for is given back only once the input queued before it reached the service and was
     * answered: Escape sends the click held back for a second one, then the release, and `piwi/driveStop` after them;
     * a key sent as soon as Interact is on again goes after the give-back.
     */
    fun testTheStopIsGivenBackAfterTheInputQueuedBeforeIt() {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        sessions.inSight = { true }
        inputMillis = 100
        try {
            val jpeg = ByteArrayOutputStream().also { ImageIO.write(BufferedImage(1280, 800, BufferedImage.TYPE_INT_RGB), "jpg", it) }
            image = PausedImage("image/jpeg", Base64.getEncoder().encodeToString(jpeg.toByteArray()), 1280, 800)
            val pageObject = file("tests/pages/order.page.ts", page)
            val since = "2026-10-28T11:00:00.000Z"
            val stop = RunStop("pause", "Click getByRole('button', { name: 'Pay now' })", uri(pageObject), 3, 4, null, false, since)
            hear(RunSession("ed-10", base.path, listOf(RunWorker(0, 0, "stopped", test(), stop, takes = listOf("view", "input", "pick-at")))))
            waitFor("the paused page") { sessions.shown().takeIf { it.pageImage != null } }
            val panel = window.contentManager.findContent("Worker 1").component as PausedPagePanel
            val boxes = UIUtil.findComponentsOfType(panel, JToggleButton::class.java)
            val interact = boxes.single { it.text == "Interact" }
            boxes.single { it.text == "Watch" }.doClick()
            waitFor("the watch accepted") { interact.takeIf { it.isEnabled } }
            interact.doClick()
            waitFor("Interact's release") { pageSends.takeIf { it == listOf("view on", "release") } }
            pageSends.clear()
            val picture = UIUtil.findComponentsOfType(panel, JLabel::class.java).single { it.icon is ImageIcon }
            // A click the panel holds back for a second one, then Escape, then Interact on again and a key at once.
            picture.mouseListeners.forEach { it.mousePressed(MouseEvent(picture, MouseEvent.MOUSE_PRESSED, 1L, 0, 100, 100, 1, false, MouseEvent.BUTTON1)) }
            picture.mouseListeners.forEach { it.mouseReleased(MouseEvent(picture, MouseEvent.MOUSE_RELEASED, 1L, 0, 100, 100, 1, false, MouseEvent.BUTTON1)) }
            picture.keyListeners.forEach { it.keyPressed(KeyEvent(picture, KeyEvent.KEY_PRESSED, 1L, 0, KeyEvent.VK_ESCAPE, KeyEvent.CHAR_UNDEFINED)) }
            assertFalse(panel.interacting)
            interact.doClick()
            picture.keyListeners.forEach { it.keyPressed(KeyEvent(picture, KeyEvent.KEY_PRESSED, 1L, 0, KeyEvent.VK_ENTER, KeyEvent.CHAR_UNDEFINED)) }
            waitFor("the give-back and the key") { pageSends.takeIf { sent -> "give back" in sent && sent.any { it.endsWith("Enter") } } }
            assertEquals(listOf("mouse click", "release", "give back", "key press Enter"), pageSends)
            assertEquals(DriveStopParams("ed-10", 0, since, false), drives.single())
        } finally {
            inputMillis = 0
            sessions.inSight = { it.isShowing }
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
        }
    }

    /**
     * Watch turned off, or the tab hidden, with Interact on: the input queued goes first, a key on its way, the
     * click held back for a second one and the release, then the stop is given back, then the watch ends.
     */
    fun testTheWatchEndsAfterTheInputAndTheGiveBack() {
        val window = ToolWindowManager.getInstance(project).registerToolWindow(RegisterToolWindowTask.notClosable(PiwiFailuresToolWindowFactory.ID))
        sessions.inSight = { true }
        inputMillis = 100
        try {
            val jpeg = ByteArrayOutputStream().also { ImageIO.write(BufferedImage(1280, 800, BufferedImage.TYPE_INT_RGB), "jpg", it) }
            image = PausedImage("image/jpeg", Base64.getEncoder().encodeToString(jpeg.toByteArray()), 1280, 800)
            val pageObject = file("tests/pages/order.page.ts", page)
            val since = "2026-10-28T11:00:00.000Z"
            val stop = RunStop("pause", "Click getByRole('button', { name: 'Pay now' })", uri(pageObject), 3, 4, null, false, since)
            hear(RunSession("ed-11", base.path, listOf(RunWorker(0, 0, "stopped", test(), stop, takes = listOf("view", "input", "pick-at")))))
            waitFor("the paused page") { sessions.shown().takeIf { it.pageImage != null } }
            val panel = window.contentManager.findContent("Worker 1").component as PausedPagePanel
            val boxes = UIUtil.findComponentsOfType(panel, JToggleButton::class.java)
            val live = boxes.single { it.text == "Watch" }
            val interact = boxes.single { it.text == "Interact" }
            val picture = UIUtil.findComponentsOfType(panel, JLabel::class.java).single { it.icon is ImageIcon }
            fun interacting() {
                live.doClick()
                waitFor("the watch accepted") { interact.takeIf { it.isEnabled } }
                interact.doClick()
                waitFor("Interact's release") { pageSends.takeIf { it == listOf("view on", "release") } }
                pageSends.clear()
            }
            fun click() {
                picture.mouseListeners.forEach { it.mousePressed(MouseEvent(picture, MouseEvent.MOUSE_PRESSED, 1L, 0, 100, 100, 1, false, MouseEvent.BUTTON1)) }
                picture.mouseListeners.forEach { it.mouseReleased(MouseEvent(picture, MouseEvent.MOUSE_RELEASED, 1L, 0, 100, 100, 1, false, MouseEvent.BUTTON1)) }
            }
            interacting()
            picture.keyListeners.forEach { it.keyPressed(KeyEvent(picture, KeyEvent.KEY_PRESSED, 1L, 0, KeyEvent.VK_ENTER, KeyEvent.CHAR_UNDEFINED)) }
            waitFor("the key on its way") { pageSends.takeIf { it.isNotEmpty() } }
            click()
            live.doClick()
            assertFalse(panel.interacting)
            waitFor("the watch ended") { pageSends.takeIf { "view off" in it } }
            assertEquals(listOf("key press Enter", "mouse click", "release", "give back", "view off"), pageSends)
            pageSends.clear()
            // Hidden, the tab sends what it holds and gives the stop back before its watch ends too.
            interacting()
            click()
            panel.visibilityChanged?.invoke(false)
            assertFalse(panel.interacting)
            waitFor("the watch ended") { pageSends.takeIf { "view off" in it } }
            assertEquals(listOf("mouse click", "release", "give back", "view off"), pageSends)
            assertEquals(List(2) { DriveStopParams("ed-11", 0, since, false) }, drives)
        } finally {
            inputMillis = 0
            sessions.inSight = { it.isShowing }
            ToolWindowManager.getInstance(project).unregisterToolWindow(PiwiFailuresToolWindowFactory.ID)
        }
    }

    /** The IDE's breakpoints go to a live run as it starts and as they change, filtered as a run's start filters them. */
    fun testTheBreakpointsFollowTheIdesWhileTheRunGoesOn() {
        val type = TestLineBreakpointType()
        XBreakpointType.EXTENSION_POINT_NAME.point.registerExtension(type, testRootDisposable)
        val spec = file("tests/checkout.spec.ts", "test('pays', async ({ page }) => {\n  await page.goto('/');\n});\n")
        val service = project.service<PiwiProjectService>()
        service.statusChanged(StatusResult(listOf(ContextStatus(root = base.path, connected = true))))
        val manager = XDebuggerManager.getInstance(project).breakpointManager
        // Every run takes them, a run heard of but not started here too.
        PiwiUserSettings.state().breakpoints = "always"
        try {
            hear(running("ed-3"))
            assertEquals(SetRunBreakpointsParams("ed-3", emptyList()), waitFor("the breakpoints at the start") { breakpoints.firstOrNull() })
            val breakpoint = WriteAction.computeAndWait<com.intellij.xdebugger.breakpoints.XLineBreakpoint<XBreakpointProperties<*>>, Throwable> {
                manager.addLineBreakpoint(type, spec.url, 1, null)
            }
            assertEquals(
                SetRunBreakpointsParams("ed-3", listOf(EditorBreakpoint(uri(spec), 1))),
                waitFor("the breakpoint added") { breakpoints.getOrNull(1) },
            )
            // Two lines written above it: the IDE moves the breakpoint with its line (as its highlighter does outside
            // tests, `updatePosition`), the run keeps its line, and nothing is sent.
            val document = com.intellij.openapi.fileEditor.FileDocumentManager.getInstance().getDocument(spec)!!
            myFixture.openFileInEditor(spec)
            WriteCommandAction.runWriteCommandAction(project) { document.insertString(0, "// one\n// two\n") }
            WriteAction.runAndWait<Throwable> { (breakpoint as com.intellij.xdebugger.impl.breakpoints.XLineBreakpointImpl<*>).setLine(3) }
            Thread.sleep(300)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertEquals(2, breakpoints.size)
            WriteAction.runAndWait<Throwable> { manager.removeBreakpoint(breakpoint) }
            assertEquals(SetRunBreakpointsParams("ed-3", emptyList()), waitFor("the breakpoint removed") { breakpoints.getOrNull(2) })
            // One set on a line of the edited file is sent as the run's line.
            val added = WriteAction.computeAndWait<com.intellij.xdebugger.breakpoints.XLineBreakpoint<XBreakpointProperties<*>>, Throwable> {
                manager.addLineBreakpoint(type, spec.url, 3, null)
            }
            assertEquals(
                SetRunBreakpointsParams("ed-3", listOf(EditorBreakpoint(uri(spec), 1))),
                waitFor("the breakpoint added in the edited file") { breakpoints.getOrNull(3) },
            )
            WriteAction.runAndWait<Throwable> { manager.removeBreakpoint(added) }
            waitFor("the second breakpoint removed") { breakpoints.getOrNull(4) }
            // A run that ended hears nothing more.
            hear(RunSession("ed-3", ended = true))
            WriteAction.runAndWait<Throwable> { manager.addLineBreakpoint(type, spec.url, 1, null) }
            Thread.sleep(300)
            assertEquals(5, breakpoints.size)
        } finally {
            PiwiUserSettings.state().breakpoints = "debug"
            WriteAction.runAndWait<Throwable> { manager.allBreakpoints.filter { it.type === type }.forEach { manager.removeBreakpoint(it) } }
            // No service runs here: a read leaves nothing of the pushed status to the next tests.
            service.refreshStatus()
            val deadline = System.currentTimeMillis() + 10_000
            while (service.status != null && System.currentTimeMillis() < deadline) Thread.sleep(20)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        }
    }

    /**
     * With the default `debug`, a Debug with Piwi run takes the IDE's breakpoints, a plain Run and a run started in a
     * terminal none.
     */
    fun testOnlyADebugWithPiwiRunTakesTheBreakpointsByDefault() {
        val type = TestLineBreakpointType()
        XBreakpointType.EXTENSION_POINT_NAME.point.registerExtension(type, testRootDisposable)
        val spec = file("tests/checkout.spec.ts", "test('pays', async ({ page }) => {\n  await page.goto('/');\n});\n")
        val service = project.service<PiwiProjectService>()
        service.statusChanged(StatusResult(listOf(ContextStatus(root = base.path, connected = true))))
        val manager = XDebuggerManager.getInstance(project).breakpointManager
        try {
            assertEquals("debug", Glue.breakpointsMode(PiwiUserSettings.state().breakpoints))
            sessions.started("ed-debug", emptyList(), takes = true)
            sessions.started("ed-plain", emptyList(), takes = false)
            hear(running("ed-debug"))
            hear(running("ed-plain"))
            WriteAction.runAndWait<Throwable> { manager.addLineBreakpoint(type, spec.url, 1, null) }
            assertEquals(
                SetRunBreakpointsParams("ed-debug", listOf(EditorBreakpoint(uri(spec), 1))),
                waitFor("the Debug with Piwi run's breakpoint") { breakpoints.firstOrNull { it.ref == "ed-debug" } },
            )
            Thread.sleep(300)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            assertTrue("a plain Run is sent none", breakpoints.none { it.ref == "ed-plain" })
            assertTrue("a terminal's run takes none", editorBreakpoints.none { it.places.isNotEmpty() })
            // A rerun of each (the Run tool window's Rerun) takes them as its run did.
            val before = breakpoints.size
            for (ref in listOf("ed-debug", "ed-plain")) {
                hear(RunSession(ref, base.path, emptyList(), ended = true))
                hear(running(ref))
            }
            assertEquals(
                SetRunBreakpointsParams("ed-debug", listOf(EditorBreakpoint(uri(spec), 1))),
                waitFor("the rerun's breakpoint") { breakpoints.drop(before).firstOrNull { it.ref == "ed-debug" } },
            )
            assertTrue("a plain Run's rerun is sent none", breakpoints.none { it.ref == "ed-plain" })
        } finally {
            WriteAction.runAndWait<Throwable> { manager.allBreakpoints.filter { it.type === type }.forEach { manager.removeBreakpoint(it) } }
            service.refreshStatus()
            val deadline = System.currentTimeMillis() + 10_000
            while (service.status != null && System.currentTimeMillis() < deadline) Thread.sleep(20)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        }
    }

    /** A run's tab draws its tests in the IDE's test tree as its workers begin and end them, its output beside them. */
    fun testARunTabDrawsTheRunsTestsAsItsWorkersBeginAndEndThem() {
        val spec = file("tests/cart.spec.ts", "test('adds a mug', async () => {});\n")
        val handler = NopProcessHandler()
        val relay = TestTreeRelay(handler)
        val trees = project.service<PiwiRunTestTrees>()
        trees.follow("ed-tree", relay)
        fun begin(worker: Int, id: String, title: String) = RunTestEvent(
            "ed-tree", base.path, worker, "test-begin", RunTest(id, listOf("cart", title), uri(spec), 0, "chromium"),
        )
        // Heard before the tab shows: kept until the relay starts.
        trees.heard(begin(0, "a", "adds a mug"))
        val view = PiwiRunTab.testConsole(project, relay, "Piwi: cart.spec.ts") { _, _ -> null }
        relay.startNotify()
        handler.startNotify()
        trees.heard(begin(1, "b", "removes it"))
        trees.heard(RunTestEvent("ed-tree", base.path, 0, "test-end", status = "passed", ok = true))
        trees.heard(RunTestEvent("ed-tree", base.path, 1, "test-end", status = "failed", ok = false))
        handler.destroyProcess()
        val console = view as com.intellij.execution.testframework.sm.runner.ui.SMTRunnerConsoleView
        val root = console.resultsViewer.testsRootNode
        val tests = waitFor("the run's two tests ended") {
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
            root.allTests.filter { it.isLeaf }.takeIf { leaves -> leaves.size == 2 && leaves.none { it.isInProgress } }
        }
        assertEquals(listOf("adds a mug" to true, "removes it" to false), tests.map { it.name to it.isPassed })
        assertEquals(
            listOf("chromium", "tests/cart.spec.ts", "cart"),
            generateSequence(tests[0].parent) { it.parent }.takeWhile { it != root }.map { it.name }.toList().reversed(),
        )
        Disposer.dispose(view)
    }

    /**
     * A run started in a terminal: the service hears the IDE's breakpoints as they stand, which such a run starts with;
     * its stop says where it runs, offers End the test, which answers it, and no Stop, which is the terminal's.
     */
    fun testARunStartedInATerminalTakesTheBreakpointsAndEndsThere() {
        val type = TestLineBreakpointType()
        XBreakpointType.EXTENSION_POINT_NAME.point.registerExtension(type, testRootDisposable)
        val spec = file("tests/checkout.spec.ts", "test('pays', async ({ page }) => {\n  await page.goto('/');\n});\n")
        val service = project.service<PiwiProjectService>()
        service.statusChanged(StatusResult(listOf(ContextStatus(root = base.path, connected = true))))
        val manager = XDebuggerManager.getInstance(project).breakpointManager
        // A run a terminal starts takes them with `always`.
        PiwiUserSettings.state().breakpoints = "always"
        try {
            WriteAction.runAndWait<Throwable> { manager.addLineBreakpoint(type, spec.url, 1, null) }
            assertEquals(
                SetBreakpointsParams(listOf(EditorBreakpoint(uri(spec), 1))),
                waitFor("the IDE's breakpoints") { editorBreakpoints.lastOrNull()?.takeIf { it.places.isNotEmpty() } },
            )
            val since = "2026-10-25T10:00:21.000Z"
            val stop = RunStop("breakpoint", "Fill \"one\" locator('input')", uri(spec), 1, 2, null, true, since)
            hear(RunSession("terminal-41-1", base.path, listOf(RunWorker(0, 0, "stopped", test(), stop, takes = listOf("end"))), terminal = true))
            val renderer = sessions.shown().inlays.single().renderer as StopInlay
            assertEquals("Stopped at a breakpoint · Fill \"one\" locator('input') · run in a terminal", renderer.text)
            assertTrue("End the test, in the inlay's menu", Glue.canEnd(sessions.stops().single()))
            myFixture.openFileInEditor(spec)
            val actions = ActionManager.getInstance()
            assertFalse("a terminal's run is the terminal's to stop", myFixture.testAction(actions.getAction("Piwi.StopRun")).isEnabled)
            assertTrue(myFixture.testAction(actions.getAction("Piwi.EndTest")).isEnabled)
            assertEquals(RunControlParams("terminal-41-1", 0, "end", since = since), waitFor("End the test") { controls.firstOrNull() })
        } finally {
            PiwiUserSettings.state().breakpoints = "debug"
            WriteAction.runAndWait<Throwable> { manager.allBreakpoints.filter { it.type === type }.forEach { manager.removeBreakpoint(it) } }
            service.refreshStatus()
            val deadline = System.currentTimeMillis() + 10_000
            while (service.status != null && System.currentTimeMillis() < deadline) Thread.sleep(20)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        }
    }

    /** While a Pause waits for the call a test runs, End the test ends it there: `give-up`, naming the worker and no stop. */
    fun testEndTheTestWhileAPauseWaitsGivesUpTheCall() {
        val spec = file("tests/checkout.spec.ts", "test('pays', async ({ page }) => {\n  await page.goto('/');\n});\n")
        val waiting = RunWaiting("Click getByRole('button', { name: 'Pay' })", uri(spec), 1, null, true)
        hear(RunSession("ed-1", base.path, listOf(RunWorker(0, 0, "running", test(), pausing = true, waiting = waiting))))
        myFixture.openFileInEditor(spec)
        assertTrue(myFixture.testAction(ActionManager.getInstance().getAction("Piwi.EndTest")).isEnabled)
        assertEquals(RunControlParams("ed-1", 0, "give-up"), waitFor("End the test") { controls.firstOrNull() })
    }

    /** A line breakpoint any file takes, as the JavaScript debugger's takes a spec's lines. */
    private class TestLineBreakpointType : XLineBreakpointType<XBreakpointProperties<*>>("piwi-test-line", "Piwi test line") {
        override fun createBreakpointProperties(file: VirtualFile, line: Int): XBreakpointProperties<*>? = null
    }
}
