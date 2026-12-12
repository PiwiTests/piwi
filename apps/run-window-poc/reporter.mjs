// The run's side of the run window, in Playwright's runner process: which tests run, each attempt's begin and end, and
// the call each test is in (its Playwright calls and `test.step`s, not those of fixtures and hooks). With `--list`, the
// suite's tests, written to the file POC_LIST_FILE names.
import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';

const LIST_FILE = process.env.POC_LIST_FILE;

export default class RunWindowReporter {
  constructor() {
    this.queue = [];
    this.socket =
      process.env.POC_HOST && !LIST_FILE
        ? new WebSocket(`${process.env.POC_HOST}/?role=reporter&token=${process.env.POC_TOKEN ?? ''}`)
        : null;
    this.open = this.socket
      ? new Promise((resolve) => {
          this.socket.addEventListener('open', () => resolve(true), { once: true });
          this.socket.addEventListener('error', () => resolve(false), { once: true });
        })
      : Promise.resolve(false);
    void this.open.then((open) => open && this.queue.splice(0).forEach((text) => this.socket.send(text)));
  }

  send(message) {
    if (!this.socket) return;
    const text = JSON.stringify({ ...message, at: Date.now() });
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(text);
    else this.queue.push(text);
  }

  onBegin(config, suite) {
    if (LIST_FILE) writeFileSync(LIST_FILE, JSON.stringify(listed(config, suite)));
    else this.send({ type: 'begin-run', ids: suite.allTests().map((test) => test.id) });
  }

  onTestBegin(test, result) {
    this.send({ type: 'begin', id: test.id, lane: result.parallelIndex, retry: result.retry });
  }

  onStepBegin(test, result, step) {
    if (step.category !== 'pw:api' && step.category !== 'test.step' && step.category !== 'expect') return;
    for (let parent = step.parent; parent; parent = parent.parent) {
      if (parent.category === 'fixture' || parent.category === 'hook') return;
    }
    this.send({ type: 'step', id: test.id, lane: result.parallelIndex, title: step.title });
  }

  onTestEnd(test, result) {
    // The error up to its call log, without the terminal's colors: the run window shows plain text.
    // eslint-disable-next-line no-control-regex -- matches the escape that starts a terminal color
    const message = result.error?.message?.replace(/\u001B\[[0-9;]*m/g, '');
    const error = message
      ?.split(/\n\s*Call log:/)[0]
      .split('\n')
      .filter((line) => line.trim())
      .slice(0, 6)
      .join('\n');
    this.send({
      type: 'end',
      id: test.id,
      lane: result.parallelIndex,
      retry: result.retry,
      status: result.status,
      expected: result.status === test.expectedStatus,
      error: error || null,
      duration: result.duration,
    });
  }

  async onEnd(result) {
    this.send({ type: 'end-run', status: result.status });
    if (await this.open) await new Promise((resolve) => setTimeout(resolve, 100));
    this.socket?.close();
  }

  printsToStdio() {
    return false;
  }
}

/**
 * Each test with what the run window shows of it, and the line of a `--test-list` file that runs it alone: its project,
 * its file from the config's root and its titles.
 */
function listed(config, suite) {
  const projects = new Set(suite.allTests().map((test) => test.parent.project()?.name ?? ''));
  return suite.allTests().map((test) => {
    const project = test.parent.project()?.name ?? '';
    const file = relative(config.rootDir, test.location.file).replaceAll('\\', '/');
    const titles = [];
    for (let parent = test.parent; parent?.type === 'describe'; parent = parent.parent)
      if (parent.title) titles.unshift(parent.title);
    titles.push(test.title);
    return {
      id: test.id,
      title: test.title,
      file: projects.size > 1 ? `${file} [${project}]` : file,
      line: test.location.line,
      testList: [...(project ? [`[${project}]`] : []), file, ...titles].join(' › '),
    };
  });
}
