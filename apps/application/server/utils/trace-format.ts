/**
 * What Piwi makes of each part of a Playwright trace: the archive's root files and folders, every event type with its
 * keys, the keys of a frame's and a resource's snapshot and of a request's parts, every method of an `event` event and
 * the keys of a WebSocket's messages. Each part is `read`,
 * naming what reads it, or `ignored`, saying why nothing does. `tests/unit/trace-format.test.ts` checks the recorded
 * traces against this list: after a Playwright upgrade, `scripts/record-evidence-trace.mjs` records its fixture again,
 * and anything the new trace holds that is not listed here fails the test by name.
 */

/** What reads a part of a trace, or why nothing does. */
export type TraceFormatUse = { read: string } | { ignored: string };

/** An event type of a `.trace` or `.network` file: what reads it, and each of its keys. */
export interface TraceEventFormat {
  use: TraceFormatUse;
  keys: Record<string, TraceFormatUse>;
}

export interface TraceFormatInventory {
  /** The archive's root files, by extension. */
  files: Record<string, TraceFormatUse>;
  /** The archive's top-level folders. */
  folders: Record<string, TraceFormatUse>;
  types: Record<string, TraceEventFormat>;
  /** The keys of the `snapshot` a `frame-snapshot` or a `resource-snapshot` event carries. */
  snapshotKeys: Record<'frame-snapshot' | 'resource-snapshot', Record<string, TraceFormatUse>>;
  /** The keys of a request's parts, inside a `resource-snapshot`'s snapshot: where its headers and bodies are. */
  requestKeys: Record<RequestPart, Record<string, TraceFormatUse>>;
  /** The methods of an `event` event (`pageError`), whatever class sends them. */
  eventMethods: Record<string, TraceFormatUse>;
  /** The keys of a line of a WebSocket's messages file, the resource its `response.content` names. */
  socketMessageKeys: Record<string, TraceFormatUse>;
}

/** A part of a `resource-snapshot`'s snapshot, by its path. */
export type RequestPart = 'request' | 'request.postData' | 'response' | 'response.content';

const read = (by: string): TraceFormatUse => ({ read: by });
const ignored = (why: string): TraceFormatUse => ({ ignored: why });

const TYPE = read('every event is told apart by its type');
const CALL_ID = read('the action the event belongs to');
const REPORTER_ATTACHMENTS = ignored(
  "the reporter uploads each attachment with the test's result; an imported trace's are not shown",
);
const REPORTER_ANNOTATIONS = ignored(
  "the reporter sends the test's annotations with its result; an imported trace's are not shown",
);
const ACTION_KEYS: Record<string, TraceFormatUse> = {
  type: TYPE,
  callId: read('the action, in every view that names one'),
  class: read("the action's protocol name, and whether it is a runner action (`Test`)"),
  method: read("the action's protocol name; a runner action's step category"),
  params: read("the action's arguments: the locator and the URL a step names"),
  startTime: read("the action's place on the time axis"),
  pageId: read('the page the action ran in'),
  parentId: read('the action this one ran inside'),
  title: read("the action's name (`traceActionLabel`)"),
  subtitle: read("the locator or URL after the action's name"),
  group: read('the group Playwright files a runner action under'),
  stepId: read('the runner action a library call ran for'),
  stack: read("the action's source location"),
  apiName: read("the action's name in an older trace format"),
};

export const TRACE_FORMAT: TraceFormatInventory = {
  files: {
    trace: read('parseTraceTexts: the actions, snapshots, console, errors and contexts'),
    network: read('parseNetworkTexts: the network list'),
    stacks: read('parseStacksTexts: the full call stack'),
  },
  folders: {
    resources: read(
      'snapshot assets, network bodies and, before 1.63, screencast frames: moved to the pool at ingestion',
    ),
    src: read('traceSourceReader: the source of the full call stack, from 1.63'),
    screencast: read('the screencast frames of the Screen lane, from 1.63'),
    screenshots: read("an action's screenshots, in the Screen tab"),
    aria: read("an action's accessibility tree snapshots"),
    attachments: REPORTER_ATTACHMENTS,
  },
  types: {
    before: {
      use: read('parseTraceTexts: opens an action'),
      keys: { ...ACTION_KEYS, beforeSnapshot: read("the action's before snapshot, named in a v8 trace") },
    },
    after: {
      use: read('parseTraceTexts: closes an action'),
      keys: {
        type: TYPE,
        callId: CALL_ID,
        endTime: read("the action's end on the time axis"),
        error: read("the action's error, and which action failed"),
        afterSnapshot: read("the action's after snapshot, named in a v8 trace"),
        annotations: REPORTER_ANNOTATIONS,
        attachments: read(
          'the names and types of the attachments an action made, marked in the action list and shown under the action',
        ),
        result: read("readCallResult: the value a call returned, in the action's details"),
        point: ignored('the point an action clicked is read from its `input` event'),
      },
    },
    action: {
      use: read('parseTraceTexts: one self-contained action, in a trace from before the `before`/`after` pair'),
      keys: {
        ...ACTION_KEYS,
        endTime: read("the action's end on the time axis"),
        error: read("the action's error, and which action failed"),
        log: read("the action's call log"),
        pointers: read("the action's snapshots"),
      },
    },
    input: {
      use: read('parseTraceTexts: where an action clicked'),
      keys: {
        type: TYPE,
        callId: CALL_ID,
        point: read("the pointer drawn on the page and over the screenshot at the action's input"),
        box: read("the target's box drawn over the screenshot at the action's input"),
        inputSnapshot: ignored("the snapshot of the input's moment: the action's after snapshot stands for it"),
      },
    },
    log: {
      use: read("parseTraceTexts: an action's call log"),
      keys: {
        type: TYPE,
        callId: CALL_ID,
        message: read('the line of the call log'),
        time: read("each line's moment, in the Log tab; when a call retried, on the axis; the trace's end, when last"),
      },
    },
    'context-options': {
      use: read('the browser, platform and clock anchor of the trace'),
      keys: {
        type: TYPE,
        origin: read('whether the trace was recorded by the test runner or the library'),
        browserName: read('the browser'),
        title: read("the test's title, for an imported trace"),
        wallTime: read('the clock anchor: monotonic time to wall-clock time'),
        monotonicTime: read('the clock anchor: monotonic time to wall-clock time'),
        playwrightVersion: read('the Playwright version'),
        platform: read('the trace model: the operating system'),
        testTimeout: read("the test's timeout"),
        options: read("the context's options: viewport, locale, timezone, user agent"),
        annotations: REPORTER_ANNOTATIONS,
        contextId: ignored('one trace file holds one context'),
        sdkLanguage: read("the trace model: the language the test was written in, which a locator's syntax follows"),
        testIdAttributeName: read('the trace model: the attribute `getByTestId` reads'),
        version: ignored("the trace format's version: each event is read by its shape"),
      },
    },
    error: {
      use: read("parseTraceTexts: an error the test raised outside an action's own"),
      keys: { type: TYPE, message: read('the error message'), stack: read("the error's stack") },
    },
    event: {
      use: read('parseTraceTexts: the methods `eventMethods` marks read'),
      keys: {
        type: TYPE,
        class: ignored('an event is told apart by its method'),
        method: read('which event it is'),
        params: read("the event's content"),
        time: read("the event's place on the time axis"),
        pageId: read('the page an uncaught error came from: the Console tab narrows to a page'),
        event: read("the event's content, in an older trace format"),
        startTime: read("the event's place on the time axis, in an older trace format"),
      },
    },
    'frame-snapshot': {
      use: read('the DOM view and the picker: one frame of the page at an action'),
      keys: { type: TYPE, snapshot: read('the snapshot, by the keys `snapshotKeys` lists') },
    },
    'resource-snapshot': {
      use: read('parseNetworkTexts: one request'),
      keys: { type: TYPE, snapshot: read('the request, by the keys `snapshotKeys` lists') },
    },
    'aria-snapshot': {
      use: read("an action's accessibility tree, before it, at its input and after it"),
      keys: {
        type: TYPE,
        callId: CALL_ID,
        file: read('the archive entry holding the tree'),
        phase: read('before the action, at its input (`action`) or after it'),
        pageId: ignored('the action names the page'),
        timestamp: ignored("the action's own times place it"),
      },
    },
    screenshot: {
      use: read("an action's screenshot, before it, at its input and after it"),
      keys: {
        type: TYPE,
        callId: CALL_ID,
        file: read('the archive entry holding the image'),
        phase: read('before the action, at its input (`action`) or after it'),
        pageId: ignored('the action names the page'),
        timestamp: ignored("the action's own times place it"),
      },
    },
    'screencast-frame': {
      use: read('the Screen lane: the page between actions'),
      keys: {
        type: TYPE,
        file: read('the archive entry holding the image, from 1.63'),
        sha1: read('the resource holding the image, before 1.63'),
        pageId: read('the page the frame shows'),
        timestamp: read("the frame's place on the time axis"),
        width: read("the frame's size"),
        height: read("the frame's size"),
        frameSwapWallTime: read('the time a snapshot is matched with, to draw its canvases from the nearest frame'),
      },
    },
    console: {
      use: read('the console list'),
      keys: {
        type: TYPE,
        messageType: read('the level of the message'),
        text: read('the message'),
        args: read("the message's arguments, when it has no text"),
        time: read("the message's place on the time axis"),
        location: read('where the page logged it'),
        pageId: read('the page that logged it: the Console tab narrows to a page'),
      },
    },
    stdout: {
      use: read("parseTraceTexts: what the test wrote to stdout, the trace model's events"),
      keys: {
        type: TYPE,
        text: read('what the test wrote'),
        base64: read('what the test wrote as a Buffer'),
        timestamp: read('its place on the time axis'),
      },
    },
    stderr: {
      use: read("parseTraceTexts: what the test wrote to stderr, the trace model's events"),
      keys: {
        type: TYPE,
        text: read('what the test wrote'),
        base64: read('what the test wrote as a Buffer'),
        timestamp: read('its place on the time axis'),
      },
    },
  },
  snapshotKeys: {
    'frame-snapshot': {
      callId: read('the action the snapshot belongs to'),
      phase: read('before, at or after the action'),
      snapshotName: read("the snapshot's name, in a v8 trace"),
      pageId: read('the page the pointer is drawn on, and whose screencast its canvases are drawn from'),
      frameId: read('the frame, and the iframe that shows it'),
      frameUrl: read("the frame's address: the base of its stylesheets and images"),
      html: read("the frame's document"),
      isMainFrame: read("whether it is the page's own frame or an iframe's"),
      doctype: read("the document's doctype"),
      viewport: read('the size the page is shown at'),
      timestamp: read('the screencast frame nearest it, which its canvases are drawn from'),
      wallTime: read('the screencast frame nearest it, matched by wall-clock time as the trace viewer does'),
      collectionTime: ignored('how long Playwright took to take the snapshot'),
      resourceOverrides: ignored('a stylesheet the page changed after loading it is inlined as it was fetched'),
    },
    'resource-snapshot': {
      startedDateTime: read('when the request started'),
      time: read("the request's duration"),
      request: read('the method, address, headers and body sent'),
      response: read('the status, headers and body received'),
      timings: read("the request's phases"),
      serverIPAddress: ignored("the server's address is not shown"),
      _monotonicTime: read("the request's place on the time axis"),
      _resourceType: read('the kind of resource'),
      _failureText: read('why the request failed'),
      _apiRequestRef: read("a request of the test's API client: the API tag of the request list"),
      _wasFulfilled: read("the test's route answered it: the request list's route tag and the route clue"),
      _wasAborted: read("the test's route aborted it: the request list's route tag"),
      _wasContinued: read("the test's route passed it on: the request list's route tag"),
      _frameref: read("the frame that made it: a document request of a page's main frame is a navigation"),
      pageref: read('the page that made it: the Network tab narrows to a page, the navigations of each page'),
      _securityDetails: ignored('the TLS details are not shown'),
      _serverPort: ignored("the port is in the request's address"),
      cache: ignored('Playwright leaves it empty'),
    },
  },
  requestKeys: {
    request: {
      method: read('the method'),
      url: read('the address'),
      headers: read('the headers sent, secret ones masked'),
      bodySize: read('the size of the body sent'),
      postData: read('the body sent, by the keys `request.postData` lists'),
      cookies: ignored('the cookies are in the headers, masked'),
      queryString: ignored('the query is read from the address'),
      httpVersion: ignored('the HTTP version is not shown'),
      headersSize: ignored("the headers' size is not shown"),
    },
    'request.postData': {
      text: read('the body sent, when the trace holds it inline'),
      mimeType: read('the type of the body sent'),
      _sha1: read('the resource holding the body sent, before trace format v9'),
      _file: read('the resource holding the body sent'),
      params: ignored("a form's fields are in its body"),
    },
    response: {
      status: read('the status'),
      statusText: read("the status's text"),
      headers: read('the headers received, secret ones masked'),
      bodySize: read('the size of the body received, when its content gives none'),
      content: read('the body received, by the keys `response.content` lists'),
      _transferSize: read('the bytes transferred'),
      _failureText: read('why the request failed'),
      cookies: ignored('the cookies are in the headers, masked'),
      httpVersion: ignored('the HTTP version is not shown'),
      headersSize: ignored("the headers' size is not shown"),
      redirectURL: ignored("a redirect's target is not shown"),
    },
    'response.content': {
      size: read('the size of the body received'),
      mimeType: read('the type of the body received'),
      _sha1: read('the resource holding the body received, before trace format v9'),
      _file: read('the resource holding the body received'),
      compression: ignored('the body is shown as received, its compression not'),
    },
  },
  eventMethods: {
    pageError: read('an uncaught error in the page, listed with the console'),
    console: read('a console message, in an older trace format'),
    __create__: read('a request, in an older trace format'),
    __update__: read("a request's response, in an older trace format"),
    page: read("a page opened, and the page that opened it: the trace model's pages and events"),
    pageClosed: read("a page closed: the trace model's pages and events"),
    dialog: read("a dialog a page opened, its type and message: the trace model's events"),
    download: read("a download a page started, its file name and URL: the trace model's events"),
  },
  socketMessageKeys: {
    type: read('whether the page sent the message or received it'),
    time: read("the message's place on the time axis"),
    opcode: read('whether the message is text or binary'),
    data: read("the message's text, masked, or a binary message's size"),
  },
};
