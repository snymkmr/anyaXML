import * as vscode from "vscode";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { ChildProcess, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { createDeflateRaw } from "node:zlib";
import { parser as createSaxParser } from "sax";

const diagnosticCollectionName = "anyaxml";
const maximumSynchronizedFileSize = 50 * 1024 * 1024;
// Formatting an open document this large shows a progress notification.
const minimumProgressDocumentSize = 10 * 1024 * 1024;

type ProgressPhase = "validate" | "check" | "format" | "minify";

const progressPhaseLabels: Record<ProgressPhase, string> = {
  validate: "Validating XML",
  check: "Checking XML",
  format: "Formatting XML",
  minify: "Minifying XML"
};

interface PowerShellRunOptions {
  /** Called with each progress line the script prints (requires the script's -Progress switch). */
  onProgress?: (phase: string, percent: number) => void;
  /** Stops the script when cancellation is requested. */
  token?: vscode.CancellationToken;
}

class XmlOperationCancelledError extends Error {
  constructor() {
    super("The XML operation was cancelled.");
  }
}

/** Parses an "ANYXML_PROGRESS<TAB>phase<TAB>percent" line printed by the PowerShell scripts. */
export function parseProgressLine(line: string): { phase: string; percent: number } | undefined {
  const match = /^ANYXML_PROGRESS\t([A-Za-z]+)\t(\d{1,3})\s*$/.exec(line);
  if (!match) {
    return undefined;
  }
  return { phase: match[1], percent: Math.min(100, Number(match[2])) };
}

/**
 * Combines per-pass progress into one bar. Each pass gets an equal share of the bar, in
 * the given order; the message names the current pass ("Validating XML… 62%").
 */
export function createStepProgressReporter(
  phases: readonly ProgressPhase[],
  report: (value: { message: string; increment: number }) => void
): (phase: string, percent: number) => void {
  let reported = 0;
  let currentIndex = 0;
  return (phase, percent) => {
    const index = phases.indexOf(phase as ProgressPhase, currentIndex);
    if (index < 0) {
      return;
    }
    currentIndex = index;
    const total = ((index + percent / 100) / phases.length) * 100;
    const increment = Math.max(0, total - reported);
    reported += increment;
    report({ message: `${progressPhaseLabels[phases[index]]}… ${percent}%`, increment });
  };
}

interface XmlTablePreview {
  columns: string[];
  rows: Array<Record<string, string>>;
  sourcePath: string;
  totalRows: number;
}

interface XmlTableCandidate {
  path: string;
  rows: Array<Record<string, unknown>>;
  columns: number;
  depth: number;
}

interface XmlPreviewNode {
  name: string;
  attributes: Record<string, string>;
  text: string[];
  children: Map<string, XmlPreviewNode[]>;
}

interface XmlTablePage {
  type: "page";
  columns: string[];
  rows: Array<Record<string, string>>;
  sourcePath: string;
  page: number;
  pageSize: number;
  totalRows: number;
  requestId: number;
}

interface XmlPathStat {
  count: number;
  depth: number;
  childCount: number;
  attributeCount: number;
  repeatedChildPaths: Set<string>;
}

interface XmlStreamFrame {
  name: string;
  path: string;
  childCount: number;
  attributeCount: number;
  childCountsByName: Map<string, number>;
  repeatedChildPaths: Set<string>;
}

interface XmlStreamEvents {
  open(tag: { name: string; attributes: Record<string, string> }): void;
  close(name: string): void;
  text(text: string): void;
}

interface ValidationState {
  version: number;
  diagnostic?: vscode.Diagnostic;
}

interface LargeFileValidationState {
  uri: vscode.Uri;
  isValid: boolean;
  line?: number;
  column?: number;
  message?: string;
}

export function activate(context: vscode.ExtensionContext): void {
  const diagnostics = vscode.languages.createDiagnosticCollection(diagnosticCollectionName);
  const validationTimers = new Map<string, NodeJS.Timeout>();
  const validationStates = new Map<string, ValidationState>();
  const pendingValidations = new Set<string>();
  let largeFileValidationState: LargeFileValidationState | undefined;
  let pendingLargeFileValidation: vscode.Uri | undefined;
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 20);
  statusBar.name = "AnyaXML XML Validation";

  const updateStatusBar = (): void => {
    if (pendingLargeFileValidation) {
      statusBar.show();
      statusBar.command = {
        command: "anyaxml.validateXml",
        title: "Refresh XML validation",
        arguments: [pendingLargeFileValidation]
      };
      statusBar.text = "$(sync~spin) XML";
      statusBar.color = undefined;
      statusBar.tooltip = `Checking ${path.basename(pendingLargeFileValidation.fsPath)}…`;
      return;
    }

    if (largeFileValidationState) {
      const largeFile = largeFileValidationState;
      statusBar.show();
      statusBar.command = {
        command: "anyaxml.validateXml",
        title: "Refresh XML validation",
        arguments: [largeFile.uri]
      };
      statusBar.text = "$(circle-filled) XML";
      const fileName = path.basename(largeFile.uri.fsPath);
      if (largeFile.isValid) {
        statusBar.color = new vscode.ThemeColor("testing.iconPassed");
        statusBar.tooltip = `${fileName} has no XML syntax errors. Click to refresh validation.`;
      } else {
        statusBar.text = `$(circle-filled) XML: ${formatStatusBarIssue(`Line ${largeFile.line}, column ${largeFile.column}: ${largeFile.message ?? "XML syntax error"}`)}`;
        statusBar.color = new vscode.ThemeColor("testing.iconFailed");
        statusBar.tooltip = `${fileName}, line ${largeFile.line}, column ${largeFile.column}: ${largeFile.message}\nClick to refresh validation.`;
      }
      return;
    }

    const document = vscode.window.activeTextEditor?.document;
    if (!isXmlDocument(document)) {
      statusBar.hide();
      return;
    }

    statusBar.show();
    statusBar.command = {
      command: "anyaxml.validateXml",
      title: "Refresh XML validation",
      arguments: [document.uri]
    };
    const key = document.uri.toString();
    if (pendingValidations.has(key)) {
      statusBar.text = "$(sync~spin) XML";
      statusBar.color = undefined;
      statusBar.tooltip = "Checking XML syntax…";
      return;
    }

    const state = validationStates.get(key);
    statusBar.text = "$(circle-filled) XML";
    if (!state) {
      statusBar.color = new vscode.ThemeColor("testing.iconFailed");
      statusBar.tooltip = "XML has not been validated. Click to refresh validation.";
      return;
    }

    if (state.version !== document.version) {
      statusBar.color = new vscode.ThemeColor("testing.iconFailed");
      statusBar.tooltip = "XML changed since the last validation. Click to refresh validation.";
      return;
    }

    if (!state.diagnostic) {
      statusBar.color = new vscode.ThemeColor("testing.iconPassed");
      statusBar.tooltip = "No XML syntax errors. Click to refresh validation.";
      return;
    }

    const line = state.diagnostic.range.start.line + 1;
    const column = state.diagnostic.range.start.character + 1;
    statusBar.text = `$(circle-filled) XML: ${formatStatusBarIssue(`Line ${line}, column ${column}: ${state.diagnostic.message}`)}`;
    statusBar.color = new vscode.ThemeColor("testing.iconFailed");
    statusBar.tooltip = `Line ${line}, column ${column}: ${state.diagnostic.message}\nClick to refresh validation.`;
  };

  const validateNow = (document: vscode.TextDocument): void => {
    const key = document.uri.toString();
    const timer = validationTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      validationTimers.delete(key);
    }
    pendingValidations.delete(key);
    validateDocument(document, diagnostics, validationStates);
    updateStatusBar();
  };

  const scheduleValidation = (document: vscode.TextDocument): void => {
    if (!isXmlDocument(document)) {
      return;
    }

    const key = document.uri.toString();
    const existingTimer = validationTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    pendingValidations.add(key);
    updateStatusBar();
    validationTimers.set(
      key,
      setTimeout(() => {
        validationTimers.delete(key);
        pendingValidations.delete(key);
        validateDocument(document, diagnostics, validationStates);
        updateStatusBar();
      }, 500)
    );
  };

  context.subscriptions.push(diagnostics);
  context.subscriptions.push(statusBar);
  context.subscriptions.push(
    vscode.languages.registerDocumentFormattingEditProvider("xml", {
      provideDocumentFormattingEdits: async (document, options, token) => {
        try {
          const version = document.version;
          const formatted = await formatXmlWithProgress(document, context, false, getIndentSetting(document, options), token);
          if (document.version !== version) {
            throw new Error("The XML document changed while formatting was running. Run Format Document again.");
          }
          return [replaceWholeDocument(document, formatted)];
        } catch (error) {
          if (!(error instanceof XmlOperationCancelledError)) {
            void vscode.window.showErrorMessage(errorMessage(error));
          }
          return [];
        }
      }
    })
  );

  const transformXmlCommand = async (resource: vscode.Uri | undefined, minify: boolean): Promise<void> => {
    if (resource?.scheme === "file") {
      try {
        const stat = await fs.stat(resource.fsPath);
        if (stat.size > maximumSynchronizedFileSize) {
          pendingLargeFileValidation = resource;
          largeFileValidationState = undefined;
          updateStatusBar();
          try {
            await vscode.window.withProgress({
              location: vscode.ProgressLocation.Notification,
              title: "AnyaXML",
              cancellable: true
            }, async (progress, token) => {
              const phases: ProgressPhase[] = minify ? ["validate", "check", "minify"] : ["validate", "format"];
              const onProgress = createStepProgressReporter(phases, (value) => progress.report(value));
              onProgress("validate", 0);
              const validation = await validateLargeXmlFile(
                context.asAbsolutePath("validateXML.ps1"),
                resource,
                { onProgress, token }
              );
              largeFileValidationState = validation;
              if (!validation.isValid) {
                void vscode.window.showErrorMessage(
                  `Cannot convert ${path.basename(resource.fsPath)}: XML syntax error at line ${validation.line}, column ${validation.column}: ${validation.message}`
                );
                return;
              }

              const outputPath = await getTransformOutputPath(resource.fsPath, minify);
              await runPowerShell(
                context.asAbsolutePath("formatXML.ps1"),
                resource.fsPath,
                outputPath,
                minify,
                false,
                getIndentSetting(resource),
                { onProgress, token }
              );
              const action = minify ? "Minified copy" : "Formatted copy";
              void vscode.window.showInformationMessage(`${action} saved to ${outputPath}`);
            });
          } finally {
            pendingLargeFileValidation = undefined;
            updateStatusBar();
          }
          return;
        }
      } catch (error) {
        if (error instanceof XmlOperationCancelledError) {
          void vscode.window.showInformationMessage(`${minify ? "Minifying" : "Formatting"} ${path.basename(resource.fsPath)} was cancelled.`);
          return;
        }
        void vscode.window.showErrorMessage(errorMessage(error));
        return;
      }
    }

    let document: vscode.TextDocument | undefined;
    try {
      document = await resolveXmlDocument(resource);
    } catch (error) {
      void vscode.window.showErrorMessage(errorMessage(error));
      return;
    }
    if (!document) {
      void vscode.window.showWarningMessage("Select or open an XML file before converting it.");
      return;
    }

    try {
      const editor = vscode.window.visibleTextEditors.find(
        (candidate) => candidate.document.uri.toString() === document!.uri.toString()
      ) ?? await vscode.window.showTextDocument(document);
      const version = document.version;
      const formatted = await formatXmlWithProgress(document, context, minify, getIndentSetting(document, editor.options));
      if (document.version !== version) {
        throw new Error("The XML document changed while conversion was running. Run the command again.");
      }
      const applied = await editor.edit((edit) => edit.replace(fullDocumentRange(document!), formatted));
      if (!applied) {
        throw new Error("VS Code could not apply the formatted XML edits.");
      }
    } catch (error) {
      if (error instanceof XmlOperationCancelledError) {
        return;
      }
      void vscode.window.showErrorMessage(errorMessage(error));
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("anyaxml.formatXml", (resource?: vscode.Uri) =>
      transformXmlCommand(resource, false)
    ),
    vscode.commands.registerCommand("anyaxml.oneLineXml", (resource?: vscode.Uri) =>
      transformXmlCommand(resource, true)
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anyaxml.validateXml", validateCommand)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("anyaxml.previewXmlAsTable", previewXmlAsTableCommand)
  );

  async function previewXmlAsTableCommand(resource?: vscode.Uri): Promise<void> {
    let largeFilePath: string | undefined;
    if (resource?.scheme === "file") {
      try {
        const stat = await fs.stat(resource.fsPath);
        if (stat.size > maximumSynchronizedFileSize) {
          largeFilePath = resource.fsPath;
        }
      } catch (error) {
        void vscode.window.showErrorMessage(errorMessage(error));
        return;
      }
    }

    let document: vscode.TextDocument | undefined;
    let preview: XmlTablePreview | undefined;
    let refreshRequestId = 0;
    let fileName = largeFilePath ? path.basename(largeFilePath) : "";
    if (!largeFilePath) {
      try {
        document = await resolveXmlDocument(resource);
      } catch (error) {
        void vscode.window.showErrorMessage(errorMessage(error));
        return;
      }
      if (!document) {
        void vscode.window.showWarningMessage("Select or open an XML file before previewing it as a table.");
        return;
      }
      fileName = path.basename(document.uri.fsPath) || "Untitled XML";
      const xml = document.getText();
      const validation = XMLValidator.validate(xml);
      if (validation !== true) {
        void vscode.window.showErrorMessage(
          `Cannot preview malformed XML. Syntax error at line ${validation.err.line}, column ${validation.err.col}: ${validation.err.msg}`
        );
        return;
      }

      try {
        const parser = new XMLParser({
          ignoreAttributes: false,
          attributeNamePrefix: "@",
          parseTagValue: false,
          parseAttributeValue: false,
          isArray: (_name, _jPath, _isLeafNode, isAttribute) => !isAttribute
        });
        preview = buildXmlTablePreview(parser.parse(xml));
      } catch (error) {
        void vscode.window.showErrorMessage(`Could not create XML table preview: ${errorMessage(error)}`);
        return;
      }
    }

    const panel = vscode.window.createWebviewPanel(
      "anyaxml.tablePreview",
      `XML Table: ${fileName}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true }
    );
    panel.webview.html = renderXmlTablePreview(panel.webview, fileName);
    let previewWindowMode: "main" | "poppedOut" = "main";

    const sendPage = (
      filter: string,
      page: number,
      pageSize: number,
      requestId: number,
      exactMatch = false
    ): void => {
      if (!preview) {
        return;
      }
      void panel.webview.postMessage(queryXmlTable(preview, filter, page, pageSize, requestId, exactMatch));
    };
    const messageSubscription = panel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!isRecord(message)) {
        return;
      }
      if (message.type === "windowAction" || message.type === "popout") {
        const currentMode = previewWindowMode;
        const nextMode = message.mode === "main" || message.mode === "poppedOut"
          ? message.mode
          : currentMode === "poppedOut" ? "main" : "poppedOut";
        const isPoppedOut = nextMode === "main";
        const command = isPoppedOut
          ? "workbench.action.restoreEditorsToMainWindow"
          : "workbench.action.moveEditorToNewWindow";
        previewWindowMode = nextMode;
        void panel.webview.postMessage({ type: "windowMode", mode: nextMode });
        void vscode.commands.executeCommand(command).then(undefined, (error: unknown) => {
          previewWindowMode = currentMode;
          void vscode.window.showErrorMessage(`Could not ${isPoppedOut ? "pop in" : "pop out"} the XML preview: ${errorMessage(error)}`);
          void panel.webview.postMessage({ type: "windowMode", mode: previewWindowMode });
        });
        return;
      }
      if (message.type === "refresh") {
        const requestId = ++refreshRequestId;
        try {
          let refreshed: XmlTablePreview;
          if (largeFilePath) {
            refreshed = await vscode.window.withProgress({
              location: vscode.ProgressLocation.Notification,
              title: "Refreshing AnyaXML preview",
              cancellable: false
            }, (progress) => {
              let reportedProgress = 0;
              return buildXmlTablePreviewFromFile(largeFilePath, (percentage) => {
                const boundedProgress = Math.max(reportedProgress, Math.min(100, percentage));
                progress.report({
                  increment: boundedProgress - reportedProgress,
                  message: `${Math.round(boundedProgress)}%`
                });
                reportedProgress = boundedProgress;
              });
            });
          } else if (document) {
            const xml = document.getText();
            const validation = XMLValidator.validate(xml);
            if (validation !== true) {
              throw new Error(`XML syntax error at line ${validation.err.line}, column ${validation.err.col}: ${validation.err.msg}`);
            }
            const parser = new XMLParser({
              ignoreAttributes: false,
              attributeNamePrefix: "@",
              parseTagValue: false,
              parseAttributeValue: false,
              isArray: (_name, _jPath, _isLeafNode, isAttribute) => !isAttribute
            });
            refreshed = buildXmlTablePreview(parser.parse(xml));
          } else {
            throw new Error("The XML source is no longer available.");
          }
          if (requestId !== refreshRequestId) {
            return;
          }
          preview = refreshed;
          panel.webview.html = renderXmlTablePreview(panel.webview, fileName);
        } catch (error) {
          if (requestId === refreshRequestId) {
            void panel.webview.postMessage({ type: "refreshError", message: errorMessage(error) });
          }
        }
        return;
      }
      if (message.type === "export") {
        if (!preview) {
          void vscode.window.showWarningMessage("The XML preview is still loading.");
          return;
        }
        const sourceUri = largeFilePath ? vscode.Uri.file(largeFilePath) : document?.uri;
        const filter = typeof message.filter === "string" ? message.filter : "";
        void exportXmlPreviewForExcel(preview, sourceUri, fileName, filter, message.exactMatch === true)
          .catch((error: unknown) => vscode.window.showErrorMessage(`Could not export Excel workbook: ${errorMessage(error)}`));
        return;
      }
      if (message.type === "ready") {
        if (message.mode === "main" || message.mode === "poppedOut") {
          previewWindowMode = message.mode;
        }
        void panel.webview.postMessage({ type: "windowMode", mode: previewWindowMode });
        if (preview) {
          sendPage("", 0, 50, 0);
        }
        return;
      }
      if (message.type === "query") {
        sendPage(
          typeof message.filter === "string" ? message.filter : "",
          typeof message.page === "number" ? message.page : 0,
          typeof message.pageSize === "number" ? message.pageSize : 50,
          typeof message.requestId === "number" ? message.requestId : 0,
          message.exactMatch === true
        );
      }
    });
    panel.onDidDispose(() => messageSubscription.dispose());

    if (largeFilePath) {
      const initialRequestId = refreshRequestId;
      try {
        const initialPreview = await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification,
          title: "Reading XML for AnyaXML preview",
          cancellable: false
        }, (progress) => {
          let reportedProgress = 0;
          return buildXmlTablePreviewFromFile(largeFilePath, (percentage) => {
            const boundedProgress = Math.max(reportedProgress, Math.min(100, percentage));
            progress.report({
              increment: boundedProgress - reportedProgress,
              message: `${Math.round(boundedProgress)}%`
            });
            reportedProgress = boundedProgress;
          });
        });
        if (initialRequestId !== refreshRequestId) {
          return;
        }
        preview = initialPreview;
        sendPage("", 0, 50, 0);
      } catch (error) {
        if (initialRequestId === refreshRequestId) {
          panel.webview.html = renderXmlTablePreviewError(panel.webview, fileName, errorMessage(error));
        }
      }
    }
  }

  async function validateCommand(resource?: vscode.Uri): Promise<void> {
    if (resource?.scheme === "file") {
      try {
        const stat = await fs.stat(resource.fsPath);
        if (stat.size > maximumSynchronizedFileSize) {
          pendingLargeFileValidation = resource;
          largeFileValidationState = undefined;
          updateStatusBar();
          try {
            largeFileValidationState = await vscode.window.withProgress({
              location: vscode.ProgressLocation.Notification,
              title: "AnyaXML",
              cancellable: true
            }, (progress, token) => {
              const onProgress = createStepProgressReporter(["validate"], (value) => progress.report(value));
              onProgress("validate", 0);
              return validateLargeXmlFile(context.asAbsolutePath("validateXML.ps1"), resource, { onProgress, token });
            });
          } finally {
            pendingLargeFileValidation = undefined;
            updateStatusBar();
          }

          if (!largeFileValidationState.isValid) {
            void vscode.window.showWarningMessage(
              `${path.basename(resource.fsPath)} has an XML syntax error at line ${largeFileValidationState.line}, column ${largeFileValidationState.column}: ${largeFileValidationState.message}`
            );
          }
          return;
        }
      } catch (error) {
        pendingLargeFileValidation = undefined;
        updateStatusBar();
        if (error instanceof XmlOperationCancelledError) {
          return;
        }
        void vscode.window.showErrorMessage(errorMessage(error));
        return;
      }
    }

    let document: vscode.TextDocument | undefined;
    try {
      document = await resolveXmlDocument(resource);
    } catch (error) {
      void vscode.window.showErrorMessage(errorMessage(error));
      return;
    }
    if (!document) {
      void vscode.window.showWarningMessage("Select or open an XML file before validating.");
      return;
    }

    validateNow(document);
    const state = validationStates.get(document.uri.toString());
    if (state?.diagnostic) {
      void vscode.window.showWarningMessage("XML validation found a syntax error. See the Problems panel and status bar for its location.");
    }
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (vscode.workspace.getConfiguration("anyaxml").get<boolean>("validateOnChange", false)) {
        scheduleValidation(event.document);
      } else {
        updateStatusBar();
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (vscode.workspace.getConfiguration("anyaxml").get<boolean>("validateOnSave", true)) {
        scheduleValidation(document);
      } else {
        updateStatusBar();
      }
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      const key = document.uri.toString();
      const timer = validationTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        validationTimers.delete(key);
      }
      diagnostics.delete(document.uri);
      validationStates.delete(key);
      pendingValidations.delete(key);
      updateStatusBar();
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const document = editor?.document;
      if (largeFileValidationState && document?.uri.toString() !== largeFileValidationState.uri.toString()) {
        largeFileValidationState = undefined;
      }
      if (isXmlDocument(document) && !validationStates.has(document.uri.toString())) {
        scheduleValidation(document);
      } else {
        updateStatusBar();
      }
    })
  );

  context.subscriptions.push({
    dispose: () => {
      for (const timer of validationTimers.values()) {
        clearTimeout(timer);
      }
      validationTimers.clear();
    }
  });

  const activeDocument = vscode.window.activeTextEditor?.document;
  if (isXmlDocument(activeDocument) && !validationStates.has(activeDocument.uri.toString())) {
    scheduleValidation(activeDocument);
  } else {
    updateStatusBar();
  }
}

export function deactivate(): void {
  // VS Code disposes subscriptions registered during activation.
}

export function validateXml(xml: string): ReturnType<typeof XMLValidator.validate> {
  return XMLValidator.validate(xml);
}

async function formatXml(
  xml: string,
  context: vscode.ExtensionContext,
  minify = false,
  indent = getIndentSetting(),
  options: PowerShellRunOptions = {}
): Promise<string> {
  const validation = validateXml(xml);
  if (validation !== true) {
    throw new Error(
      `Cannot format malformed XML. Syntax error at line ${validation.err.line}, column ${validation.err.col}: ${validation.err.msg}`
    );
  }

  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "anyaxml-"));
  const inputPath = path.join(temporaryDirectory, "input.xml");
  const outputPath = path.join(temporaryDirectory, minify ? "minified.xml" : "formatted.xml");
  const scriptPath = context.asAbsolutePath("formatXML.ps1");

  try {
    await fs.writeFile(inputPath, xml, "utf8");
    // The temp file holds the editor's text as UTF-8, so tell the script to decode it as
    // UTF-8 even when the XML declaration names another encoding (e.g. ISO-8859-1).
    await runPowerShell(scriptPath, inputPath, outputPath, minify, true, indent, options);
    return (await fs.readFile(outputPath, "utf8")).replace(/^\uFEFF/, "");
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function runPowerShell(
  scriptPath: string,
  inputPath: string,
  outputPath: string,
  minify = false,
  utf8Input = false,
  indent = getIndentSetting(),
  options: PowerShellRunOptions = {}
): Promise<void> {
  const executable = getPowerShellExecutable();
  const args = [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
    "-InputFile",
    inputPath,
    "-OutputFile",
    outputPath
  ];
  if (minify) {
    args.push("-Minify");
  } else {
    args.push("-Indent", indent);
  }
  if (utf8Input) {
    args.push("-Utf8Input");
  }
  if (options.onProgress) {
    args.push("-Progress");
  }

  return new Promise((resolve, reject) => {
    if (options.token?.isCancellationRequested) {
      reject(new XmlOperationCancelledError());
      return;
    }

    let stderr = "";
    const child = spawn(executable, args, getPowerShellSpawnOptions());
    const cancellation = watchCancellation(child, options.token);

    readProgressLines(child, options.onProgress);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      cancellation.dispose();
      reject(powerShellError(error));
    });
    child.once("close", (code) => {
      cancellation.dispose();
      // A run that finished before the kill landed succeeded; keep its result.
      if (cancellation.cancelled && code !== 0) {
        // The script was killed, so it could not remove its partial output itself.
        void removePartialOutput(outputPath).finally(() => reject(new XmlOperationCancelledError()));
        return;
      }
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderr.trim() || `PowerShell formatter exited with code ${code ?? "unknown"}.`));
      }
    });
  });
}
function validateLargeXmlFile(
  scriptPath: string,
  uri: vscode.Uri,
  options: PowerShellRunOptions = {}
): Promise<LargeFileValidationState> {
  const executable = getPowerShellExecutable();
  const args = [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
    "-InputFile",
    uri.fsPath
  ];
  if (options.onProgress) {
    args.push("-Progress");
  }

  return new Promise((resolve, reject) => {
    if (options.token?.isCancellationRequested) {
      reject(new XmlOperationCancelledError());
      return;
    }

    let stdout = "";
    let stderr = "";
    const child = spawn(executable, args, getPowerShellSpawnOptions());
    const cancellation = watchCancellation(child, options.token);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    readProgressLines(child, options.onProgress);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      cancellation.dispose();
      reject(powerShellError(error));
    });
    child.once("close", (code) => {
      cancellation.dispose();
      if (cancellation.cancelled && code !== 0) {
        reject(new XmlOperationCancelledError());
        return;
      }
      if (code === 0 && stdout.includes("ANYXML_VALID")) {
        resolve({ uri, isValid: true });
        return;
      }

      const match = stdout.match(/ANYXML_ERROR\t(\d+)\t(\d+)\t([^\r\n]*)/);
      if (code === 2 && match) {
        resolve({
          uri,
          isValid: false,
          line: Number(match[1]),
          column: Number(match[2]),
          message: match[3]
        });
        return;
      }

      reject(new Error(stderr.trim() || stdout.trim() || `PowerShell validator exited with code ${code ?? "unknown"}.`));
    });
  });
}

/** Feeds the progress lines a script prints on stdout to onProgress. */
function readProgressLines(child: ChildProcess, onProgress?: (phase: string, percent: number) => void): void {
  if (!onProgress || !child.stdout) {
    return;
  }
  let buffered = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      const progress = parseProgressLine(line);
      if (progress) {
        onProgress(progress.phase, progress.percent);
      }
    }
  });
}

/** Kills the child process when the token is cancelled. */
function watchCancellation(
  child: ChildProcess,
  token?: vscode.CancellationToken
): { readonly cancelled: boolean; dispose(): void } {
  let cancelled = false;
  const subscription = token?.onCancellationRequested(() => {
    cancelled = true;
    child.kill();
  });
  return {
    get cancelled() {
      return cancelled;
    },
    dispose: () => subscription?.dispose()
  };
}

/** Removes the hidden ".<name>.<id>.tmp" file formatXML.ps1 writes before renaming it to outputPath. */
async function removePartialOutput(outputPath: string): Promise<void> {
  const directory = path.dirname(outputPath);
  const prefix = `.${path.basename(outputPath)}.`;
  try {
    const entries = await fs.readdir(directory);
    await Promise.all(
      entries
        .filter((entry) => entry.startsWith(prefix) && entry.endsWith(".tmp"))
        .map((entry) => fs.rm(path.join(directory, entry), { force: true }))
    );
  } catch {
    // Best effort: a leftover hidden temp file is harmless.
  }
}

/**
 * Runs an XML conversion of an open document, showing a cancellable progress notification
 * when the document is large enough for the wait to be noticeable.
 */
async function formatXmlWithProgress(
  document: vscode.TextDocument,
  context: vscode.ExtensionContext,
  minify: boolean,
  indent: string,
  token?: vscode.CancellationToken
): Promise<string> {
  const xml = document.getText();
  if (Buffer.byteLength(xml, "utf8") < minimumProgressDocumentSize) {
    return formatXml(xml, context, minify, indent, { token });
  }

  return vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: "AnyaXML",
    cancellable: true
  }, (progress, progressToken) => {
    const phases: ProgressPhase[] = minify ? ["check", "minify"] : ["format"];
    const onProgress = createStepProgressReporter(phases, (value) => progress.report(value));
    onProgress(phases[0], 0);
    const source = new vscode.CancellationTokenSource();
    const subscriptions = [
      progressToken.onCancellationRequested(() => source.cancel()),
      token?.onCancellationRequested(() => source.cancel())
    ];
    return formatXml(xml, context, minify, indent, { onProgress, token: source.token }).finally(() => {
      subscriptions.forEach((subscription) => subscription?.dispose());
      source.dispose();
    });
  });
}

function getPowerShellExecutable(): string {
  const configuredExecutable = vscode.workspace
    .getConfiguration("anyaxml")
    .get<string>("powershellExecutable", "")
    .trim();
  if (configuredExecutable) {
    return configuredExecutable;
  }

  if (process.platform === "win32") {
    return "powershell.exe";
  }

  const commonInstallPaths = process.platform === "darwin"
    ? ["/opt/homebrew/bin/pwsh", "/usr/local/bin/pwsh"]
    : ["/usr/bin/pwsh", "/usr/local/bin/pwsh"];
  return commonInstallPaths.find((candidate) => existsSync(candidate)) ?? "pwsh";
}

type EditorIndentOptions = { insertSpaces?: boolean | string; tabSize?: number | string };

// Returns the formatter script's -Indent value: "tab" or a number of spaces (1-8).
// `editorOptions` is the file's own { insertSpaces, tabSize } and is used only when
// anyaxml.indent is "editor".
export function resolveIndentSetting(indent: string | undefined, editorOptions?: EditorIndentOptions): string {
  if (indent === "2" || indent === "4") {
    return indent;
  }
  if (indent === "editor" && editorOptions?.insertSpaces === true) {
    const tabSize = Number(editorOptions.tabSize);
    return String(Number.isInteger(tabSize) && tabSize > 0 ? Math.min(tabSize, 8) : 4);
  }
  return "tab";
}

function getIndentSetting(
  scope?: vscode.TextDocument | vscode.Uri,
  editorOptions?: EditorIndentOptions
): string {
  const uri = scope instanceof vscode.Uri ? scope : scope?.uri;
  const indent = vscode.workspace.getConfiguration("anyaxml", uri).get<string>("indent", "tab");
  if (indent !== "editor" || editorOptions) {
    return resolveIndentSetting(indent, editorOptions);
  }
  const editorConfig = vscode.workspace.getConfiguration("editor", scope ? { uri, languageId: "xml" } : undefined);
  return resolveIndentSetting(indent, {
    insertSpaces: editorConfig.get<boolean>("insertSpaces", true),
    tabSize: editorConfig.get<number>("tabSize", 4)
  });
}

function getPowerShellSpawnOptions(): { windowsHide: true; env: NodeJS.ProcessEnv } {
  const env = { ...process.env };
  if (process.platform === "darwin") {
    env.COMPlus_UseProfileOptimization ??= "0";
  }
  return { windowsHide: true, env };
}

function powerShellError(error: unknown): Error {
  const executable = getPowerShellExecutable();
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`Could not start PowerShell (${executable}). Install PowerShell or set anyaxml.powershellExecutable. ${detail}`);
}

function validateDocument(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection,
  validationStates: Map<string, ValidationState>
): void {
  if (!isXmlDocument(document)) {
    return;
  }

  const result = validateXml(document.getText());
  const key = document.uri.toString();
  if (result === true) {
    diagnostics.delete(document.uri);
    validationStates.set(key, { version: document.version });
    return;
  }

  const line = Math.max(0, result.err.line - 1);
  const character = Math.max(0, result.err.col - 1);
  const position = new vscode.Position(line, character);
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(position, position),
    result.err.msg,
    vscode.DiagnosticSeverity.Error
  );
  diagnostic.source = "AnyaXML";
  diagnostic.code = result.err.code;
  diagnostics.set(document.uri, [diagnostic]);
  validationStates.set(key, { version: document.version, diagnostic });
}

async function resolveXmlDocument(resource?: vscode.Uri): Promise<vscode.TextDocument | undefined> {
  const document = resource
    ? await vscode.workspace.openTextDocument(resource)
    : vscode.window.activeTextEditor?.document;
  return isXmlDocument(document) ? document : undefined;
}

async function getTransformOutputPath(inputPath: string, minify: boolean): Promise<string> {
  const extension = path.extname(inputPath) || ".xml";
  const inputStem = path.basename(inputPath, path.extname(inputPath));
  const stem = inputStem.replace(/_(?:formatted|minified|oneline)(?:_\d+)?$/i, "");
  const directory = path.dirname(inputPath);

  for (let suffix = 0; suffix < 1000; suffix++) {
    const markerBase = minify ? "_minified" : "_formatted";
    const marker = suffix === 0 ? markerBase : `${markerBase}_${suffix}`;
    const candidate = path.join(directory, `${stem}${marker}${extension}`);
    try {
      await fs.access(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return candidate;
      }
      throw error;
    }
  }

  throw new Error("Could not choose a name for the output file.");
}

function isXmlDocument(document: vscode.TextDocument | undefined): document is vscode.TextDocument {
  if (!document) {
    return false;
  }

  const extension = path.extname(document.uri.fsPath).toLowerCase();
  return document.languageId === "xml" || [".xml", ".xsd", ".xsl", ".xslt"].includes(extension);
}

function replaceWholeDocument(document: vscode.TextDocument, text: string): vscode.TextEdit {
  return vscode.TextEdit.replace(fullDocumentRange(document), text);
}

function fullDocumentRange(document: vscode.TextDocument): vscode.Range {
  return new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatStatusBarIssue(message: string): string {
  const normalized = message.replace(/\s+/g, " ").trim();
  return normalized.length > 80 ? `${normalized.slice(0, 79)}…` : normalized;
}

export function buildXmlTablePreview(parsedXml: unknown): XmlTablePreview {
  const objectCandidates: XmlTableCandidate[] = [];
  const scalarCandidates: Array<{ path: string; values: unknown[]; depth: number }> = [];

  const visit = (value: unknown, currentPath: string, depth: number): void => {
    if (Array.isArray(value)) {
      if (value.length > 0 && value.every(isRecord)) {
        const rows = value as Array<Record<string, unknown>>;
        const columns = new Set<string>();
        const repeatedPaths = collectRepeatedXmlPaths(rows);
        for (const row of rows) {
          for (const column of Object.keys(flattenXmlRecord(row, repeatedPaths))) {
            columns.add(column);
          }
        }
        objectCandidates.push({ path: currentPath, rows, columns: columns.size, depth });
      } else if (value.length > 1 && value.every((item) => !isRecord(item) && !Array.isArray(item))) {
        scalarCandidates.push({ path: currentPath, values: value, depth });
      }

      for (const item of value) {
        visit(item, currentPath, depth);
      }
      return;
    }

    if (!isRecord(value)) {
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      visit(child, currentPath ? `${currentPath}.${key}` : key, depth + 1);
    }
  };

  visit(parsedXml, "", 0);

  if (objectCandidates.length > 0) {
    objectCandidates.sort((left, right) => {
      const leftIsRepeated = left.rows.length > 1;
      const rightIsRepeated = right.rows.length > 1;
      return Number(rightIsRepeated) - Number(leftIsRepeated) ||
        (leftIsRepeated && rightIsRepeated ? left.depth - right.depth : 0) ||
        right.rows.length - left.rows.length ||
        right.columns - left.columns ||
        right.depth - left.depth;
    });
    const repeatedCandidate = objectCandidates[0];
    const selected = repeatedCandidate.rows.length > 1
      ? objectCandidates
        .filter((candidate) =>
          candidate.rows.length === 1 &&
          candidate.path !== repeatedCandidate.path &&
          repeatedCandidate.path.startsWith(`${candidate.path}.`) &&
          isXmlPathUnderCollection(candidate.path)
        )
        .sort((left, right) => left.depth - right.depth)[0] ?? repeatedCandidate
      : repeatedCandidate;
    const repeatedPaths = collectRepeatedXmlPaths(selected.rows);
    const rows = selected.rows.map((row) => flattenXmlRecord(row, repeatedPaths));
    return {
      columns: collectColumns(rows),
      rows,
      sourcePath: selected.path,
      totalRows: rows.length
    };
  }

  if (scalarCandidates.length > 0) {
    scalarCandidates.sort((left, right) => right.values.length - left.values.length || left.depth - right.depth);
    const selected = scalarCandidates[0];
    const rows = selected.values.map((value) => ({ Value: formatXmlValue(value) }));
    return {
      columns: ["Value"],
      rows,
      sourcePath: selected.path,
      totalRows: rows.length
    };
  }

  const rootName = isRecord(parsedXml) ? Object.keys(parsedXml)[0] : undefined;
  const rootValue = rootName ? (parsedXml as Record<string, unknown>)[rootName] : parsedXml;
  const rootNode = Array.isArray(rootValue) ? rootValue[0] : rootValue;
  const row = isRecord(rootNode)
    ? flattenXmlRecord(rootNode, collectRepeatedXmlPaths([rootNode]))
    : { Value: formatXmlValue(rootNode) };
  const rows = [row];
  return {
    columns: collectColumns(rows),
    rows,
    sourcePath: rootName ?? "XML",
    totalRows: rows.length
  };
}

export async function buildXmlTablePreviewFromFile(
  filePath: string,
  onProgress?: (percentage: number) => void
): Promise<XmlTablePreview> {
  const statistics = new Map<string, XmlPathStat>();
  const scanStack: XmlStreamFrame[] = [];
  const fileSize = onProgress ? (await fs.stat(filePath)).size : 0;
  const reportScanProgress = (scan: number) => (bytesRead: number): void => {
    if (fileSize > 0) {
      onProgress?.(((scan + Math.min(bytesRead, fileSize) / fileSize) / 2) * 100);
    }
  };

  await streamXmlFile(filePath, {
    open: (tag) => {
      if (scanStack.length > 0) {
        const parent = scanStack[scanStack.length - 1];
        parent.childCount += 1;
        parent.childCountsByName.set(tag.name, (parent.childCountsByName.get(tag.name) ?? 0) + 1);
      }
      const pathParts = scanStack.map((frame) => frame.name);
      pathParts.push(tag.name);
      const elementPath = pathParts.join(".");
      const stat = statistics.get(elementPath) ?? {
        count: 0,
        depth: pathParts.length,
        childCount: 0,
        attributeCount: 0,
        repeatedChildPaths: new Set<string>()
      };
      stat.count += 1;
      stat.attributeCount += Object.keys(tag.attributes).length;
      statistics.set(elementPath, stat);
      scanStack.push({
        name: tag.name,
        path: elementPath,
        childCount: 0,
        attributeCount: Object.keys(tag.attributes).length,
        childCountsByName: new Map<string, number>(),
        repeatedChildPaths: new Set<string>()
      });
    },
    close: () => {
      const frame = scanStack.pop();
      if (!frame) {
        return;
      }
      for (const [childName, count] of frame.childCountsByName) {
        if (count > 1) frame.repeatedChildPaths.add(childName);
      }
      const stat = statistics.get(frame.path);
      if (stat) {
        stat.childCount += frame.childCount;
        for (const repeatedPath of frame.repeatedChildPaths) {
          stat.repeatedChildPaths.add(repeatedPath);
        }
      }
      const parent = scanStack[scanStack.length - 1];
      if (parent) {
        for (const repeatedPath of frame.repeatedChildPaths) {
          parent.repeatedChildPaths.add(`${frame.name}.${repeatedPath}`);
        }
      }
    },
    text: () => undefined
  }, reportScanProgress(0));

  const targetPath = selectXmlTablePath(statistics);
  const repeatedPaths = statistics.get(targetPath)?.repeatedChildPaths ?? new Set<string>();
  const rows = await collectXmlTableRows(filePath, targetPath, repeatedPaths, reportScanProgress(1));
  const columns = collectColumns(rows);
  onProgress?.(100);
  return { columns, rows, sourcePath: targetPath, totalRows: rows.length };
}

function selectXmlTablePath(statistics: Map<string, XmlPathStat>): string {
  const candidates = [...statistics.entries()];
  const repeatedRecords = candidates
    .filter(([, stat]) => stat.count > 1 && stat.childCount + stat.attributeCount > 0)
    .sort((left, right) => {
      const leftStat = left[1];
      const rightStat = right[1];
      const leftShape = (leftStat.childCount + leftStat.attributeCount) / leftStat.count;
      const rightShape = (rightStat.childCount + rightStat.attributeCount) / rightStat.count;
      return leftStat.depth - rightStat.depth || rightStat.count - leftStat.count || rightShape - leftShape;
    });
  if (repeatedRecords.length > 0) {
    const repeatedPath = repeatedRecords[0][0];
    const collectionRecord = candidates
      .filter(([candidatePath, stat]) =>
        stat.count === 1 &&
        stat.childCount + stat.attributeCount > 0 &&
        repeatedPath.startsWith(`${candidatePath}.`) &&
        isXmlPathUnderCollection(candidatePath)
      )
      .sort((left, right) => left[1].depth - right[1].depth)[0];
    if (collectionRecord) {
      return collectionRecord[0];
    }
    return repeatedRecords[0][0];
  }

  const repeatedValues = candidates
    .filter(([, stat]) => stat.count > 1)
    .sort((left, right) => right[1].count - left[1].count || left[1].depth - right[1].depth);
  if (repeatedValues.length > 0) {
    return repeatedValues[0][0];
  }

  const singleRecord = candidates
    .filter(([, stat]) => stat.childCount + stat.attributeCount > 0)
    .sort((left, right) =>
      (right[1].childCount + right[1].attributeCount) - (left[1].childCount + left[1].attributeCount) ||
      left[1].depth - right[1].depth
    );
  return singleRecord[0]?.[0] ?? candidates[0]?.[0] ?? "XML";
}

function isXmlPathUnderCollection(xmlPath: string): boolean {
  const pathParts = xmlPath.split(".");
  if (pathParts.length < 2) {
    return false;
  }

  const parentName = pathParts[pathParts.length - 2].toLowerCase();
  return parentName.endsWith("ies") ||
    (parentName.endsWith("s") && !/(ss|us|is)$/.test(parentName));
}

async function collectXmlTableRows(
  filePath: string,
  targetPath: string,
  repeatedPaths: Set<string>,
  onBytesRead?: (bytesRead: number) => void
): Promise<Array<Record<string, string>>> {
  const pathStack: string[] = [];
  const captureStack: XmlPreviewNode[] = [];
  const rows: Array<Record<string, string>> = [];

  await streamXmlFile(filePath, {
    open: (tag) => {
      pathStack.push(tag.name);
      const node = createXmlPreviewNode(tag.name, tag.attributes);
      if (captureStack.length > 0) {
        const parent = captureStack[captureStack.length - 1];
        const siblings = parent.children.get(tag.name) ?? [];
        siblings.push(node);
        parent.children.set(tag.name, siblings);
        captureStack.push(node);
      } else if (pathStack.join(".") === targetPath) {
        captureStack.push(node);
      }
    },
    close: () => {
      pathStack.pop();
      if (captureStack.length === 0) {
        return;
      }
      const node = captureStack.pop()!;
      if (captureStack.length === 0) {
        rows.push(flattenXmlPreviewNode(node, repeatedPaths));
      }
    },
    text: (text) => {
      const currentNode = captureStack[captureStack.length - 1];
      if (currentNode) {
        currentNode.text.push(text);
      }
    }
  }, onBytesRead);

  return rows;
}

function createXmlPreviewNode(name: string, attributes: Record<string, string>): XmlPreviewNode {
  return { name, attributes, text: [], children: new Map<string, XmlPreviewNode[]>() };
}

function flattenXmlPreviewNode(node: XmlPreviewNode, repeatedPaths: Set<string>): Record<string, string> {
  const flattened = Object.create(null) as Record<string, string>;
  const flatten = (current: XmlPreviewNode, prefix: string, canonicalPrefix: string): void => {
    for (const [name, value] of Object.entries(current.attributes)) {
      flattened[prefix ? `${prefix}.@${name}` : `@${name}`] = value;
    }

    const text = current.text.join("").trim();
    if (text) {
      const isLeaf = current.children.size === 0 && Object.keys(current.attributes).length === 0;
      flattened[prefix ? `${prefix}.#text` : isLeaf ? "Value" : "#text"] = text;
    }

    for (const [childName, children] of current.children) {
      const columnPath = prefix ? `${prefix}.${childName}` : childName;
      const canonicalPath = canonicalPrefix ? `${canonicalPrefix}.${childName}` : childName;
      const simpleValues = children.every((child) =>
        child.children.size === 0 && Object.keys(child.attributes).length === 0
      );
      if (simpleValues) {
        flattened[columnPath] = children.map((child) => child.text.join("").trim()).join(", ");
      } else if (children.length === 1 && !repeatedPaths.has(canonicalPath)) {
        flatten(children[0], columnPath, canonicalPath);
      } else {
        children.forEach((child, index) => flatten(child, `${columnPath}[${index + 1}]`, canonicalPath));
      }
    }
  };

  flatten(node, "", "");
  return flattened;
}

async function streamXmlFile(
  filePath: string,
  events: XmlStreamEvents,
  onBytesRead?: (bytesRead: number) => void
): Promise<void> {
  const input = createReadStream(filePath);
  const xmlParser = createSaxParser(true, { trim: false });
  let parseError: Error | undefined;
  let decoder: TextDecoder | undefined;
  let bytesRead = 0;
  xmlParser.onopentag = (tag) => events.open(tag);
  xmlParser.onclosetag = (name) => events.close(name);
  xmlParser.ontext = (text) => events.text(text);
  xmlParser.oncdata = (text) => events.text(text);
  xmlParser.onerror = (error) => {
    parseError ??= error;
  };

  try {
    for await (const chunk of input) {
      if (parseError) {
        throw parseError;
      }
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytesRead += bytes.byteLength;
      onBytesRead?.(bytesRead);
      decoder ??= createXmlTextDecoder(bytes);
      const text = decoder.decode(bytes, { stream: true });
      if (text) {
        xmlParser.write(text);
      }
      if (parseError) {
        throw parseError;
      }
    }
    const remainingText = decoder?.decode();
    if (remainingText) {
      xmlParser.write(remainingText);
    }
    xmlParser.close();
    if (parseError) {
      throw parseError;
    }
  } finally {
    input.destroy();
  }
}

function createXmlTextDecoder(initialBytes: Buffer): TextDecoder {
  let encoding = "utf-8";
  if (initialBytes.length >= 2 && initialBytes[0] === 0xff && initialBytes[1] === 0xfe) {
    encoding = "utf-16le";
  } else if (initialBytes.length >= 2 && initialBytes[0] === 0xfe && initialBytes[1] === 0xff) {
    encoding = "utf-16be";
  } else if (initialBytes.length >= 4 && initialBytes[0] === 0x00 && initialBytes[1] === 0x3c) {
    encoding = "utf-16be";
  } else if (initialBytes.length >= 4 && initialBytes[0] === 0x3c && initialBytes[1] === 0x00) {
    encoding = "utf-16le";
  } else {
    const declaration = initialBytes.subarray(0, 512).toString("latin1").match(/<\?xml[^>]*encoding\s*=\s*["']([^"']+)/i);
    if (declaration?.[1]) {
      encoding = declaration[1];
    }
  }
  return new TextDecoder(encoding);
}

function flattenXmlRecord(
  record: Record<string, unknown>,
  repeatedPaths: Set<string> = new Set<string>()
): Record<string, string> {
  const flattened = Object.create(null) as Record<string, string>;
  const addValue = (value: unknown, columnPath: string, canonicalPath = columnPath): void => {
    if (Array.isArray(value)) {
      if (value.length > 0 && value.every(isRecord)) {
        if (value.length === 1 && !repeatedPaths.has(canonicalPath)) {
          addValue(value[0], columnPath, canonicalPath);
        } else {
          value.forEach((item, index) => addValue(item, `${columnPath}[${index + 1}]`, canonicalPath));
        }
      } else {
        flattened[columnPath] = value.map(formatXmlValue).join(", ");
      }
      return;
    }

    if (isRecord(value)) {
      const entries = attributesFirst(Object.entries(value));
      if (entries.length === 0) {
        flattened[columnPath] = "";
        return;
      }
      for (const [key, child] of entries) {
        addValue(child, columnPath ? `${columnPath}.${key}` : key, canonicalPath ? `${canonicalPath}.${key}` : key);
      }
      return;
    }

    flattened[columnPath || "Value"] = formatXmlValue(value);
  };

  for (const [key, value] of attributesFirst(Object.entries(record))) {
    addValue(value, key);
  }
  return flattened;
}

// The parser lists an element's attributes after its children; in the XML they
// come first, so put them first to keep columns in document order.
function attributesFirst(entries: Array<[string, unknown]>): Array<[string, unknown]> {
  const attributes = entries.filter(([key]) => key.startsWith("@"));
  return attributes.length === 0 || attributes.length === entries.length
    ? entries
    : [...attributes, ...entries.filter(([key]) => !key.startsWith("@"))];
}

function collectColumns(rows: Array<Record<string, string>>): string[] {
  // Merge each row's columns in document order. A column first seen in a later
  // row (for example Identifier[3] when earlier rows have two) is inserted right
  // after the column that precedes it in that row, so groups stay together and
  // attributes such as @count stay beside the elements they describe.
  const columns: string[] = [];
  let positions = new Map<string, number>();
  for (const row of rows) {
    let cursor = -1;
    for (const column of Object.keys(row)) {
      const position = positions.get(column);
      if (position !== undefined) {
        cursor = position;
        continue;
      }
      cursor += 1;
      if (cursor === columns.length) {
        columns.push(column);
        positions.set(column, cursor);
      } else {
        columns.splice(cursor, 0, column);
        positions = new Map(columns.map((name, index) => [name, index]));
      }
    }
  }
  // Root attributes first, then the row's direct fields, then nested fields; the
  // sort is stable, so document order is kept within each group.
  const columnOrder = (column: string): number => {
    if (column.startsWith("@")) return 0;
    return column.includes(".") ? 2 : 1;
  };
  return columns.sort((left, right) => columnOrder(left) - columnOrder(right));
}

function collectRepeatedXmlPaths(records: Array<Record<string, unknown>>): Set<string> {
  const repeatedPaths = new Set<string>();
  const visit = (record: Record<string, unknown>, prefix: string): void => {
    for (const [name, value] of Object.entries(record)) {
      const currentPath = prefix ? `${prefix}.${name}` : name;
      if (Array.isArray(value)) {
        if (value.length > 1 && value.every(isRecord)) {
          repeatedPaths.add(currentPath);
        }
        for (const item of value) {
          if (isRecord(item)) visit(item, currentPath);
        }
      } else if (isRecord(value)) {
        visit(value, currentPath);
      }
    }
  };

  for (const record of records) visit(record, "");
  return repeatedPaths;
}

function formatXmlValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function queryXmlTable(
  preview: XmlTablePreview,
  filter: string,
  requestedPage: number,
  requestedPageSize: number,
  requestId: number,
  exactMatch = false
): XmlTablePage {
  const pageSize = [25, 50, 100, 200].includes(requestedPageSize) ? requestedPageSize : 50;
  const filteredRows = getFilteredXmlTableRows(preview, filter, exactMatch);
  const pageCount = Math.ceil(filteredRows.length / pageSize);
  const page = Math.min(Math.max(0, Math.floor(requestedPage)), Math.max(0, pageCount - 1));
  return {
    type: "page",
    columns: preview.columns,
    rows: filteredRows.slice(page * pageSize, (page + 1) * pageSize),
    sourcePath: preview.sourcePath,
    page,
    pageSize,
    totalRows: filteredRows.length,
    requestId
  };
}

export function getFilteredXmlTableRows(
  preview: XmlTablePreview,
  filter: string,
  exactMatch = false
): Array<Record<string, string>> {
  const normalizedFilter = filter.trim().toLocaleLowerCase();
  return normalizedFilter
    ? preview.rows.filter((row) => preview.columns.some((column) =>
      exactMatch
        ? (row[column] ?? "").toLocaleLowerCase() === normalizedFilter
        : (row[column] ?? "").toLocaleLowerCase().includes(normalizedFilter)
    ))
    : preview.rows;
}

const excelMaxRows = 1_048_576;
const excelMaxColumns = 16_384;
const zip32MaxValue = 0xffff_ffff;
const zipCrc32Table = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

interface ExcelZipEntry {
  fileName: string;
  method: number;
  flags: number;
  checksum: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

function excelColumnName(columnNumber: number): string {
  let number = columnNumber;
  let name = "";
  while (number > 0) {
    const remainder = (number - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    number = Math.floor((number - 1) / 26);
  }
  return name;
}

function escapeExcelText(value: string): string {
  const text = String(value ?? "").replace(/_x([0-9a-f]{4})_/gi, "_x005F_x$1_");
  let escaped = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x0d || code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || (code >= 0xd800 && code <= 0xdfff) || code === 0xfffe || code === 0xffff) {
      escaped += `_x${code.toString(16).toUpperCase().padStart(4, "0")}_`;
    } else if (character === "&") escaped += "&amp;";
    else if (character === "<") escaped += "&lt;";
    else if (character === ">") escaped += "&gt;";
    else if (character === '"') escaped += "&quot;";
    else if (character === "'") escaped += "&apos;";
    else escaped += character;
  }
  return escaped;
}

function* excelWorksheetRowXml(row: string[], rowNumber: number): Generator<string> {
  yield `<row r="${rowNumber}">`;
  for (let columnIndex = 0; columnIndex < row.length; columnIndex += 1) {
    const cellReference = `${excelColumnName(columnIndex + 1)}${rowNumber}`;
    yield `<c r="${cellReference}" t="inlineStr"><is><t xml:space="preserve">${escapeExcelText(row[columnIndex])}</t></is></c>`;
  }
  yield "</row>";
}

function* excelWorksheetXml(headers: string[], rows: string[][]): Generator<string> {
  yield '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><sheetData>';
  yield* excelWorksheetRowXml(headers, 1);
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    yield* excelWorksheetRowXml(rows[rowIndex], rowIndex + 2);
  }
  yield "</sheetData>";
  if (rows.length > 0) yield `<autoFilter ref="A1:${excelColumnName(headers.length)}${rows.length + 1}"/>`;
  yield "</worksheet>";
}

function calculateZipCrc32(buffer: Buffer): number {
  let checksum = 0xffff_ffff;
  for (const byte of buffer) checksum = zipCrc32Table[(checksum ^ byte) & 0xff] ^ (checksum >>> 8);
  return (checksum ^ 0xffff_ffff) >>> 0;
}

function createZipLocalHeader(
  fileName: string,
  method: number,
  flags: number,
  checksum: number,
  compressedSize: number,
  uncompressedSize: number
): Buffer {
  const name = Buffer.from(fileName, "utf8");
  const header = Buffer.alloc(30 + name.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(flags, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(0x0021, 12);
  header.writeUInt32LE(checksum, 14);
  header.writeUInt32LE(compressedSize, 18);
  header.writeUInt32LE(uncompressedSize, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(0, 28);
  name.copy(header, 30);
  return header;
}

function createZipCentralHeader(entry: ExcelZipEntry): Buffer {
  const name = Buffer.from(entry.fileName, "utf8");
  const header = Buffer.alloc(46 + name.length);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(entry.flags, 8);
  header.writeUInt16LE(entry.method, 10);
  header.writeUInt16LE(0, 12);
  header.writeUInt16LE(0x0021, 14);
  header.writeUInt32LE(entry.checksum, 16);
  header.writeUInt32LE(entry.compressedSize, 20);
  header.writeUInt32LE(entry.uncompressedSize, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(entry.localOffset, 42);
  name.copy(header, 46);
  return header;
}

function createExcelWorkbookArchive(headers: string[], rows: string[][]): { headers: string[]; rows: string[][] } {
  if (headers.length === 0) throw new Error("There are no columns to export.");
  if (headers.length > excelMaxColumns) throw new Error(`Excel supports at most ${excelMaxColumns.toLocaleString()} columns per worksheet.`);
  if (rows.length + 1 > excelMaxRows) throw new Error(`Excel supports at most ${(excelMaxRows - 1).toLocaleString()} data rows plus a header row per worksheet.`);
  const checkCellLength = (value: string): void => {
    if (String(value ?? "").length > 32_767) throw new Error("Excel supports at most 32,767 characters in a cell. Shorten the data and try again.");
  };
  headers.forEach(checkCellLength);
  rows.forEach((row) => row.forEach(checkCellLength));

  return { headers, rows };
}

async function* excelWorkbookZipChunks(workbook: { headers: string[]; rows: string[][] }): AsyncGenerator<Buffer> {
  const workbookParts: Array<[string, string]> = [
    ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
    ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ["xl/workbook.xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ["xl/_rels/workbook.xml.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
    ["xl/styles.xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="0"/><fonts count="1"><font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="0"/><tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/></styleSheet>']
  ];
  const centralEntries: ExcelZipEntry[] = [];
  let archiveOffset = 0;
  for (const [fileName, content] of workbookParts) {
    const data = Buffer.from(content, "utf8");
    const checksum = calculateZipCrc32(data);
    const header = createZipLocalHeader(fileName, 0, 0x0800, checksum, data.length, data.length);
    const localOffset = archiveOffset;
    yield header;
    archiveOffset += header.length;
    yield data;
    archiveOffset += data.length;
    centralEntries.push({ fileName, method: 0, flags: 0x0800, checksum, compressedSize: data.length, uncompressedSize: data.length, localOffset });
  }

  const sheetFileName = "xl/worksheets/sheet1.xml";
  const sheetFlags = 0x0808;
  const sheetLocalOffset = archiveOffset;
  const sheetHeader = createZipLocalHeader(sheetFileName, 8, sheetFlags, 0, 0, 0);
  yield sheetHeader;
  archiveOffset += sheetHeader.length;

  let checksumState = 0xffff_ffff;
  let uncompressedSize = 0;
  const checksumStream = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null, data?: Buffer) => void): void {
      uncompressedSize += chunk.length;
      for (const byte of chunk) checksumState = zipCrc32Table[(checksumState ^ byte) & 0xff] ^ (checksumState >>> 8);
      callback(null, chunk);
    }
  });
  const deflater = createDeflateRaw();
  const compression = pipeline(Readable.from(excelWorksheetXml(workbook.headers, workbook.rows)), checksumStream, deflater);
  let compressedSize = 0;
  for await (const chunk of deflater) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    compressedSize += data.length;
    archiveOffset += data.length;
    yield data;
  }
  await compression;
  const sheetChecksum = (checksumState ^ 0xffff_ffff) >>> 0;
  if (compressedSize > zip32MaxValue || uncompressedSize > zip32MaxValue || archiveOffset > zip32MaxValue) {
    throw new Error("The exported workbook is too large for this Excel file format.");
  }
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(sheetChecksum, 4);
  descriptor.writeUInt32LE(compressedSize, 8);
  descriptor.writeUInt32LE(uncompressedSize, 12);
  yield descriptor;
  archiveOffset += descriptor.length;
  centralEntries.push({ fileName: sheetFileName, method: 8, flags: sheetFlags, checksum: sheetChecksum, compressedSize, uncompressedSize, localOffset: sheetLocalOffset });

  const centralOffset = archiveOffset;
  for (const entry of centralEntries) {
    const centralHeader = createZipCentralHeader(entry);
    yield centralHeader;
    archiveOffset += centralHeader.length;
  }
  const centralSize = archiveOffset - centralOffset;
  if (archiveOffset > zip32MaxValue || centralSize > zip32MaxValue) throw new Error("The exported workbook is too large for this Excel file format.");
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(centralEntries.length, 8);
  endRecord.writeUInt16LE(centralEntries.length, 10);
  endRecord.writeUInt32LE(centralSize, 12);
  endRecord.writeUInt32LE(centralOffset, 16);
  endRecord.writeUInt16LE(0, 20);
  yield endRecord;
}

async function writeExcelArchive(target: vscode.Uri, workbook: { headers: string[]; rows: string[][] }): Promise<void> {
  const zipStream = Readable.from(excelWorkbookZipChunks(workbook));
  if (target.scheme !== "file") {
    const chunks: Buffer[] = [];
    for await (const chunk of zipStream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    await vscode.workspace.fs.writeFile(target, Buffer.concat(chunks));
    return;
  }

  const temporaryPath = path.join(path.dirname(target.fsPath), `.${path.basename(target.fsPath)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await pipeline(zipStream, createWriteStream(temporaryPath, { flags: "wx" }));
    await fs.rename(temporaryPath, target.fsPath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function exportXmlPreviewForExcel(
  preview: XmlTablePreview,
  sourceUri: vscode.Uri | undefined,
  fallbackName: string,
  filter: string,
  exactMatch: boolean
): Promise<void> {
  const rows = getFilteredXmlTableRows(preview, filter, exactMatch).map((row) =>
    preview.columns.map((column) => row[column] ?? "")
  );
  const sourcePath = sourceUri?.scheme === "file" ? sourceUri.fsPath : "";
  const sourceName = sourcePath
    ? path.basename(sourcePath, path.extname(sourcePath))
    : path.basename(fallbackName, path.extname(fallbackName)) || "data";
  const defaultUri = sourcePath
    ? vscode.Uri.file(path.join(path.dirname(sourcePath), `${sourceName}_export.xlsx`))
    : undefined;
  const target = await vscode.window.showSaveDialog({
    defaultUri,
    saveLabel: "Export to Excel",
    filters: { "Excel workbooks": ["xlsx"] }
  });
  if (!target) {
    return;
  }
  await writeExcelArchive(target, createExcelWorkbookArchive(preview.columns, rows));
  void vscode.window.showInformationMessage(`Exported ${rows.length.toLocaleString()} rows to an Excel workbook.`);
}

function renderXmlTablePreview(webview: vscode.Webview, fileName: string): string {
  const nonce = randomBytes(16).toString("base64");
  const contentSecurityPolicy = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(fileName)} table preview</title>
  <style>
    * { box-sizing: border-box; }
    body { display: flex; flex-direction: column; height: 100vh; margin: 0; overflow: hidden; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); padding: 0 18px 12px; }
    h1 { font-size: 18px; font-weight: 600; margin: 18px 0 12px; }
    .title-bar { display: flex; align-items: center; gap: 12px; }
    .title-bar h1 { overflow-wrap: anywhere; }
    .title-actions { display: flex; align-items: center; gap: 4px; margin-left: auto; flex: 0 0 auto; }
    .icon-button { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 5px; color: var(--vscode-icon-foreground, var(--vscode-foreground)); background: transparent; border: 1px solid transparent; border-radius: 4px; cursor: pointer; }
    .icon-button:hover { background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); }
    #window-action[data-window-mode="poppedOut"] .pop-in-icon { display: block; }
    #window-action[data-window-mode="poppedOut"] .pop-out-icon { display: none; }
    .pop-in-icon { display: none; }
    .icon-button[data-exact-match="true"] { background: var(--vscode-toolbar-activeBackground, var(--vscode-list-activeSelectionBackground)); border-color: var(--vscode-focusBorder); }
    .icon-button:disabled { cursor: default; opacity: .5; }
    .icon-button svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
    .title-actions .excel-export-button { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 4px 9px; color: #fff; background: #217346; border: 1px solid #185c37; border-radius: 4px; font-size: 12px; font-weight: 600; cursor: pointer; white-space: nowrap; }
    .title-actions .excel-export-button:hover:not(:disabled) { background: #185c37; }
    .title-actions .excel-export-button:disabled { cursor: default; opacity: .5; }
    .excel-mark { display: inline-grid; place-items: center; width: 17px; height: 17px; border: 1px solid rgba(255,255,255,.8); border-radius: 2px; font-size: 11px; line-height: 1; font-weight: 700; }
    .controls { display: flex; flex: 0 0 auto; gap: 8px; align-items: center; margin-bottom: 10px; }
    .page-size-control { justify-content: flex-end; margin: 6px 0 0; }
    .table-pagination { display: flex; flex: 0 0 auto; align-items: center; justify-content: flex-end; gap: 8px; margin: 0 0 8px; }
    .page-info { flex: 0 0 auto; color: var(--vscode-descriptionForeground); font-size: 12px; margin: 0; }
    .pagination { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin: 0; }
    .pagination button { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 5px; color: var(--vscode-icon-foreground, var(--vscode-foreground)); background: transparent; border: 1px solid transparent; border-radius: 4px; }
    .pagination button:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); }
    .pagination button svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
    input, select, button { color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 2px; font: inherit; padding: 5px 8px; }
    input { flex: 1; min-width: 120px; }
    button { cursor: pointer; }
    button:disabled { cursor: default; opacity: .5; }
    .meta { display: flex; flex: 0 0 auto; justify-content: space-between; color: var(--vscode-descriptionForeground); font-size: 12px; margin-bottom: 8px; }
    .table-wrap { flex: 1 1 auto; min-height: 0; overflow: auto; border: 1px solid var(--vscode-panel-border); }
    table { border-collapse: collapse; min-width: 100%; white-space: pre-wrap; }
    th, td { border-bottom: 1px solid var(--vscode-panel-border); border-right: 1px solid var(--vscode-panel-border); padding: 7px 10px; text-align: left; vertical-align: top; }
    thead th { background: var(--vscode-editorStickyScroll-background, var(--vscode-sideBar-background)); position: sticky; top: 0; z-index: 1; }
    tbody tr:hover { background: var(--vscode-list-hoverBackground); }
    .row-number { color: var(--vscode-descriptionForeground); font-weight: 400; text-align: right; width: 1%; white-space: nowrap; }
    #status { color: var(--vscode-descriptionForeground); padding: 12px; }
  </style>
</head>
<body>
  <div class="title-bar"><h1>${escapeHtml(fileName)}</h1><div class="title-actions"><button id="export-excel" class="excel-export-button" type="button" title="Export all filtered rows as an Excel workbook (.xlsx)" aria-label="Export all filtered rows as an Excel workbook (.xlsx)" disabled><span class="excel-mark" aria-hidden="true">X</span><span>Export</span></button><button id="exact-filter" class="icon-button" data-exact-match="false" type="button" aria-pressed="false" title="Exact filtering off" aria-label="Exact filtering off" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18l-7 8v5l-4 2v-7z"/><path d="M16 17h6M16 20h6"/></svg></button><button id="refresh-preview" class="icon-button" type="button" title="Refresh preview" aria-label="Refresh preview"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.9-4L3 10"/><path d="M3 4v6h6"/><path d="M4 13a8 8 0 0 0 14.9 4L21 14"/><path d="M21 20v-6h-6"/></svg></button><button id="window-action" class="icon-button" data-window-mode="main" type="button" title="Pop out preview" aria-label="Pop out preview"><svg class="pop-out-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M19 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h6"/></svg><svg class="pop-in-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 3 12 12"/><path d="M12 6v6h6"/><path d="M15 12v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h7"/></svg></button></div></div>
  <div class="controls">
    <input id="filter" type="search" placeholder="Filter rows…" aria-label="Filter rows" disabled>
  </div>
  <div class="meta"><span id="element">Element: XML</span></div>
  <div class="table-pagination">
    <div id="page-info" class="page-info">Loading XML data…</div>
    <div class="pagination" aria-label="Table pagination">
      <button id="previous" type="button" title="Previous page" aria-label="Previous page" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 18l-6-6 6-6"/></svg></button>
      <button id="next" type="button" title="Next page" aria-label="Next page" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 18l6-6-6-6"/></svg></button>
    </div>
  </div>
  <div class="table-wrap"><table><thead id="table-head"></thead><tbody id="table-body"></tbody></table><div id="status">Loading XML data…</div></div>
  <div class="controls page-size-control">
    <label for="page-size">Rows per page</label>
    <select id="page-size" aria-label="Rows per page" disabled><option>25</option><option selected>50</option><option>100</option><option>200</option></select>
  </div>
  <script nonce="${nonce}">
    (() => {
      const api = acquireVsCodeApi();
      const filter = document.getElementById('filter');
      const pageSize = document.getElementById('page-size');
      const previous = document.getElementById('previous');
      const next = document.getElementById('next');
      const head = document.getElementById('table-head');
      const body = document.getElementById('table-body');
      const status = document.getElementById('status');
      const pageInfo = document.getElementById('page-info');
      const element = document.getElementById('element');
      const windowAction = document.getElementById('window-action');
      let windowMode = api.getState()?.windowMode === 'poppedOut' ? 'poppedOut' : 'main';
      const updateWindowMode = (mode) => {
        windowMode = mode;
        windowAction.dataset.windowMode = mode;
        windowAction.title = mode === 'poppedOut' ? 'Pop in preview' : 'Pop out preview';
        windowAction.setAttribute('aria-label', windowAction.title);
        api.setState({ ...api.getState(), windowMode: mode });
      };
      updateWindowMode(windowMode);
      const exportExcel = document.getElementById('export-excel');
      const exactFilter = document.getElementById('exact-filter');
      let page = 0;
      let requestId = 0;
      let filterTimer;
      let exactMatch = false;
      const updateExactFilter = () => {
        const label = exactMatch ? 'Exact filtering on' : 'Exact filtering off';
        exactFilter.dataset.exactMatch = String(exactMatch);
        exactFilter.setAttribute('aria-pressed', String(exactMatch));
        exactFilter.title = label;
        exactFilter.setAttribute('aria-label', label);
      };
      const request = () => {
        requestId += 1;
        status.textContent = 'Loading…';
        api.postMessage({ type: 'query', filter: filter.value, exactMatch, page, pageSize: Number(pageSize.value), requestId });
      };
      const makeCell = (tagName, value, className) => {
        const cell = document.createElement(tagName);
        if (className) cell.className = className;
        cell.textContent = value;
        return cell;
      };
      window.addEventListener('message', (event) => {
        const result = event.data;
        if (result?.type === 'windowMode') {
          updateWindowMode(result.mode === 'poppedOut' ? 'poppedOut' : 'main');
          windowAction.disabled = false;
          return;
        }
        if (result?.type === 'windowActionError') {
          windowAction.disabled = false;
          return;
        }
        if (result?.type === 'refreshError') {
          status.textContent = 'Refresh failed: ' + result.message;
          return;
        }
        if (!result || result.type !== 'page' || result.requestId !== requestId) return;
        head.replaceChildren();
        body.replaceChildren();
        const header = document.createElement('tr');
        header.appendChild(makeCell('th', '#', 'row-number'));
        for (const column of result.columns) header.appendChild(makeCell('th', column));
        head.appendChild(header);
        for (let index = 0; index < result.rows.length; index += 1) {
          const row = result.rows[index];
          const rowNumber = result.page * result.pageSize + index + 1;
          const tr = document.createElement('tr');
          tr.appendChild(makeCell('th', String(rowNumber), 'row-number'));
          for (const column of result.columns) tr.appendChild(makeCell('td', row[column] || ''));
          body.appendChild(tr);
        }
        const pages = Math.ceil(result.totalRows / result.pageSize);
        page = result.page;
        pageInfo.textContent = result.totalRows === 0
          ? '0 rows'
          : 'Page ' + (page + 1) + ' of ' + pages + ' · ' + result.totalRows.toLocaleString() + ' rows';
        element.textContent = 'Element: ' + (result.sourcePath || 'XML');
        status.textContent = result.totalRows === 0 ? 'No matching rows.' : '';
        previous.disabled = page <= 0;
        next.disabled = page + 1 >= pages;
        exportExcel.disabled = false;
        exactFilter.disabled = false;
        filter.disabled = false;
        pageSize.disabled = false;
      });
      filter.addEventListener('input', () => {
        page = 0;
        clearTimeout(filterTimer);
        filterTimer = setTimeout(request, 250);
      });
      pageSize.addEventListener('change', () => { page = 0; request(); });
      document.getElementById('refresh-preview').addEventListener('click', () => api.postMessage({ type: 'refresh' }));
      exportExcel.addEventListener('click', () => api.postMessage({ type: 'export', filter: filter.value, exactMatch }));
      exactFilter.addEventListener('click', () => {
        exactMatch = !exactMatch;
        updateExactFilter();
        page = 0;
        request();
      });
      windowAction.addEventListener('click', () => {
        const nextMode = windowMode === 'poppedOut' ? 'main' : 'poppedOut';
        updateWindowMode(nextMode);
        windowAction.disabled = true;
        api.postMessage({ type: 'windowAction', mode: nextMode });
      });
      previous.addEventListener('click', () => { if (page > 0) { page -= 1; request(); } });
      next.addEventListener('click', () => { page += 1; request(); });
      api.postMessage({ type: 'ready', mode: windowMode });
    })();
  </script>
</body>
</html>`;
}

function renderXmlTablePreviewError(webview: vscode.Webview, fileName: string, message: string): string {
  const nonce = randomBytes(16).toString("base64");
  const contentSecurityPolicy = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(fileName)} table preview</title>
  <style>
    * { box-sizing: border-box; }
    body { color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); padding: 16px; }
    .title-bar { display: flex; align-items: center; gap: 12px; }
    .title-bar h1 { font-size: 18px; margin: 0; overflow-wrap: anywhere; }
    .title-actions { display: flex; gap: 4px; margin-left: auto; }
    .icon-button { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 5px; color: var(--vscode-icon-foreground, var(--vscode-foreground)); background: transparent; border: 1px solid transparent; border-radius: 4px; cursor: pointer; }
    .icon-button:hover { background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); }
    .icon-button:disabled { opacity: .45; cursor: default; }
    #window-action[data-window-mode="poppedOut"] .pop-in-icon { display: block; }
    #window-action[data-window-mode="poppedOut"] .pop-out-icon { display: none; }
    .pop-in-icon { display: none; }
    .icon-button svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
    p { color: var(--vscode-errorForeground); white-space: pre-wrap; }
  </style>
</head>
<body>
  <div class="title-bar">
    <h1>${escapeHtml(fileName)}</h1>
    <div class="title-actions">
      <button id="refresh-preview" class="icon-button" type="button" title="Refresh preview" aria-label="Refresh preview"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.9-4L3 10"/><path d="M3 4v6h6"/><path d="M4 13a8 8 0 0 0 14.9 4L21 14"/><path d="M21 20v-6h-6"/></svg></button>
      <button id="window-action" class="icon-button" data-window-mode="main" type="button" title="Pop out preview" aria-label="Pop out preview"><svg class="pop-out-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M19 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h6"/></svg><svg class="pop-in-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 3 12 12"/><path d="M12 6v6h6"/><path d="M15 12v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h7"/></svg></button>
    </div>
  </div>
  <p id="error-message">Could not preview this XML file: ${escapeHtml(message)}</p>
  <script nonce="${nonce}">
    (() => {
      const api = acquireVsCodeApi();
      const windowAction = document.getElementById('window-action');
      let windowMode = api.getState()?.windowMode === 'poppedOut' ? 'poppedOut' : 'main';
      const updateWindowMode = (mode) => {
        windowMode = mode;
        windowAction.dataset.windowMode = mode;
        windowAction.title = mode === 'poppedOut' ? 'Pop in preview' : 'Pop out preview';
        windowAction.setAttribute('aria-label', windowAction.title);
        api.setState({ ...api.getState(), windowMode: mode });
      };
      updateWindowMode(windowMode);
      document.getElementById('refresh-preview').addEventListener('click', () => api.postMessage({ type: 'refresh' }));
      windowAction.addEventListener('click', () => {
        const nextMode = windowMode === 'poppedOut' ? 'main' : 'poppedOut';
        updateWindowMode(nextMode);
        windowAction.disabled = true;
        api.postMessage({ type: 'windowAction', mode: nextMode });
      });
      window.addEventListener('message', event => {
        if (event.data?.type === 'windowMode') {
          updateWindowMode(event.data.mode === 'poppedOut' ? 'poppedOut' : 'main');
          windowAction.disabled = false;
        } else if (event.data?.type === 'windowActionError') {
          windowAction.disabled = false;
        } else if (event.data?.type === 'refreshError') {
          document.getElementById('error-message').textContent = 'Could not refresh XML preview: ' + event.data.message;
        }
      });
      api.postMessage({ type: 'ready', mode: windowMode });
    })();
  </script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return character;
    }
  });
}
