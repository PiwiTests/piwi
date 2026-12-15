package dev.piwitests.jetbrains

import com.intellij.ide.BrowserUtil
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.impl.HTMLEditorProvider
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.text.StringUtil
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.ui.jcef.JBCefApp

/**
 * The Runs window the editor service's hub serves (`piwi/runsWindow`): every worker of a run live, its timeline and its
 * controls, in an editor tab of JCEF where the IDE has JCEF, else in the system browser. Opened by **Open the Runs
 * window**, and as the service asks (`piwi/openRunsWindow`): a test waits for a person, who is told what it needs.
 * One tab at a time: opening it again brings that tab forward.
 */
@Service(Service.Level.PROJECT)
class PiwiRunsWindow(private val project: Project) {
    /** The tab of the window, while it is open. */
    private var file: VirtualFile? = null

    /** Opens the window, showing the run `ref` first, once the service says where it is. */
    fun open(ref: String? = null) {
        ApplicationManager.getApplication().executeOnPooledThread {
            val url = project.service<PiwiProjectService>().server()?.runsWindow(RunsWindowParams(ref))?.orNull()?.url
            ApplicationManager.getApplication().invokeLater({ show(url) }, project.disposed)
        }
    }

    /** A test of a run waits for a person: the window opens or comes forward, and the person hears what it needs. */
    fun waitsForPerson(params: OpenRunsWindowParams) {
        ApplicationManager.getApplication().invokeLater({
            show(params.url)
            val text = params.text ?: return@invokeLater
            PiwiNotifier.create(PiwiNotice.REQUEST, StringUtil.escapeXmlEntities(Glue.waitsForPersonText(text))).notify(project)
        }, project.disposed)
    }

    /** Shows the window at `url`, on the event thread; says so when the service serves none. */
    private fun show(url: String?) {
        if (url == null) return PiwiCommands.notify(project, NO_RUNS_WINDOW)
        if (!JBCefApp.isSupported()) return BrowserUtil.browse(url)
        val editors = FileEditorManager.getInstance(project)
        val open = file
        if (open != null && editors.isFileOpen(open)) {
            editors.openFile(open, true)
            return
        }
        file = HTMLEditorProvider.openEditor(project, TITLE, HTMLEditorProvider.Request.url(url))?.file
    }

    companion object {
        const val TITLE = "Runs window"
        const val NO_RUNS_WINDOW = "The Piwi service serves no Runs window: its hub is not listening."
    }
}

/** **Open the Runs window**: every worker of the project's runs live, in an editor tab, while the service runs. */
class OpenRunsWindowAction : AnAction(), DumbAware {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = e.project != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val ref = e.getData(PiwiRunSessions.RUN) ?: e.getData(PiwiRunSessions.WORKER)?.ref
        project.service<PiwiRunsWindow>().open(ref)
    }
}
