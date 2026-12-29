/**
 * LSP Client Implementation
 *
 * Manages connections to language servers using JSON-RPC 2.0 over stdio.
 * Handles server lifecycle, message buffering, and request/response matching.
 */
import type { DevContainerContext } from './devcontainer.js';
import type { LspServerConfig } from './servers.js';
/** Default timeout (ms) for LSP requests. Override with OMC_LSP_TIMEOUT_MS env var. */
export declare const DEFAULT_LSP_REQUEST_TIMEOUT_MS: number;
/** How long opening a document waits for the server to process didOpen; part of the daemon call budget. */
export declare const LSP_DOCUMENT_OPEN_SETTLE_MS = 100;
export declare function getLspRequestTimeout(serverConfig: Pick<LspServerConfig, 'initializeTimeoutMs'>, method: string, baseTimeout?: number): number;
export interface Position {
    line: number;
    character: number;
}
export interface Range {
    start: Position;
    end: Position;
}
export interface Location {
    uri: string;
    range: Range;
}
export interface TextDocumentIdentifier {
    uri: string;
}
export interface TextDocumentPositionParams {
    textDocument: TextDocumentIdentifier;
    position: Position;
}
export interface Hover {
    contents: string | {
        kind: string;
        value: string;
    } | Array<string | {
        kind: string;
        value: string;
    }>;
    range?: Range;
}
export interface Diagnostic {
    range: Range;
    severity?: number;
    code?: string | number;
    source?: string;
    message: string;
}
export interface DocumentSymbol {
    name: string;
    kind: number;
    range: Range;
    selectionRange: Range;
    children?: DocumentSymbol[];
}
export interface SymbolInformation {
    name: string;
    kind: number;
    location: Location;
    containerName?: string;
}
export interface WorkspaceEdit {
    changes?: Record<string, Array<{
        range: Range;
        newText: string;
    }>>;
    documentChanges?: Array<{
        textDocument: TextDocumentIdentifier;
        edits: Array<{
            range: Range;
            newText: string;
        }>;
    }>;
}
export interface CodeAction {
    title: string;
    kind?: string;
    diagnostics?: Diagnostic[];
    isPreferred?: boolean;
    edit?: WorkspaceEdit;
    command?: {
        title: string;
        command: string;
        arguments?: unknown[];
    };
}
/**
 * LSP Client class
 */
export declare class LspClient {
    private static readonly MAX_BUFFER_SIZE;
    private process;
    private requestId;
    private pendingRequests;
    private buffer;
    private notificationTail;
    private notificationGeneration;
    private notificationWaiterRejectors;
    private openDocuments;
    private persistentDocuments;
    private openTexts;
    private pendingOpenTexts;
    private openVersions;
    private documentOpenPromises;
    private documentOperationTails;
    private activeDocumentOperations;
    private heldDocumentKeys;
    private documentQueueCancellation;
    private diagnostics;
    private diagnosticPublications;
    private invalidatedDiagnostics;
    private diagnosticWaiters;
    private workspaceRoot;
    private serverConfig;
    private devContainerContext;
    private initialized;
    private disconnected;
    private connectionGeneration;
    private terminalError;
    private _serverCapabilities;
    private _supportsPullDiagnostics;
    constructor(workspaceRoot: string, serverConfig: LspServerConfig, devContainerContext?: DevContainerContext | null);
    /**
     * Start the LSP server and initialize the connection
     */
    connect(): Promise<void>;
    /**
     * Synchronously kill the LSP server process.
     * Used in process exit handlers where async operations are not possible.
     */
    forceKill(): void;
    /**
     * Disconnect from the LSP server
     */
    disconnect(): Promise<void>;
    /**
     * Reject all pending requests with the given error.
     * Called on process exit to avoid dangling unresolved promises.
     */
    private rejectPendingRequests;
    private handleTransportFailure;
    private cancelDiagnosticWaiters;
    private throwIfTerminal;
    private isCurrentConnection;
    private assertCurrentConnection;
    /**
     * Handle incoming data from the server
     */
    private handleData;
    /**
     * Handle a parsed JSON-RPC message
     */
    private handleMessage;
    /** Reply to unsupported server requests without claiming they succeeded. */
    private handleServerRequest;
    /**
     * Handle server notifications
     */
    private handleNotification;
    /** Version of the open document whose server URI has this diagnostic key, or undefined when it is not open. */
    private openDocumentVersion;
    /** Snapshot of the text the server holds (or is receiving at didOpen) for every open document at this moment. */
    private captureOpenTexts;
    /**
     * Send a request to the server
     */
    private request;
    /**
     * Send a notification to the server (no response expected)
     */
    private notify;
    private notifyWithBackpressure;
    private enqueueOutboundWrite;
    private writeMessage;
    private writeWithBackpressure;
    private cancelPendingNotificationWrites;
    /**
     * Initialize the LSP connection
     */
    private initialize;
    /** Host-side workspace root this client was started for. */
    get rootDirectory(): string;
    /** Text the server read at didOpen, or undefined when the document is not open. */
    getOpenDocumentText(filePath: string): string | undefined;
    /** The URI of a document as the server knows it: the URI it was opened with, or fileUri() when it is not open. */
    private openedUri;
    /**
     * Open a document for editing
     */
    openDocument(filePath: string): Promise<void>;
    private ensureDocumentOpen;
    private performDocumentOpen;
    /**
     * Brings an already open document up to date with the file on disk. Sessions sharing a daemon reuse
     * their server clients, so a document another session opened must not keep its stale snapshot when
     * the file has changed. Unchanged documents keep their existing version and diagnostics.
     */
    private invalidateOpenDocumentDiagnostics;
    private refreshOpenDocument;
    /**
     * Close a document
     */
    closeDocument(filePath: string): Promise<void>;
    private closeTransientDocument;
    /**
     * Bring every retained document up to date with the file on disk. A shared daemon keeps documents opened by other
     * sessions open in the same language server, and an answer for one file can depend on those buffers.
     */
    refreshOpenDocuments(skipFilePath?: string): Promise<boolean>;
    /**
     * Read every open document from disk again. Positions the server answers with come from its copy of a document, so a
     * file edited since it was opened must be reloaded before those positions are used to write the file.
     */
    reloadOpenDocuments(): Promise<void>;
    /**
     * Run an operation while a document is open, closing only documents opened
     * by this operation. Calls for the same document are serialized so one
     * operation cannot close the document while another is still using it.
     */
    withOpenDocument<T>(filePath: string, operation: () => Promise<T>): Promise<T>;
    private queueDocumentOperation;
    /**
     * Get the language ID for a file
     */
    private getLanguageId;
    /**
     * Convert file path to URI and ensure document is open
     */
    private prepareDocument;
    /**
     * Get hover information at a position
     */
    hover(filePath: string, line: number, character: number): Promise<Hover | null>;
    /**
     * Go to definition
     */
    definition(filePath: string, line: number, character: number): Promise<Location | Location[] | null>;
    /**
     * Find all references
     */
    references(filePath: string, line: number, character: number, includeDeclaration?: boolean): Promise<Location[] | null>;
    /**
     * Get document symbols
     */
    documentSymbols(filePath: string, captureOpenText?: (openText: (filePath: string) => string | undefined) => void): Promise<DocumentSymbol[] | SymbolInformation[] | null>;
    /**
     * Search workspace symbols
     */
    workspaceSymbols(query: string): Promise<SymbolInformation[] | null>;
    /**
     * Get diagnostics for a file
     */
    getDiagnostics(filePath: string): Diagnostic[];
    /**
     * Whether the server supports LSP 3.17 pull diagnostics (textDocument/diagnostic).
     */
    get supportsPullDiagnostics(): boolean;
    get isUsable(): boolean;
    /**
     * Request diagnostics via the LSP 3.17 pull model (textDocument/diagnostic).
     * Only call when supportsPullDiagnostics is true.
     */
    pullDiagnostics(filePath: string): Promise<Diagnostic[]>;
    private revalidateOpenDocumentKey;
    private refreshInvalidatedDiagnostics;
    private revalidateOpenDocument;
    /** Request a fresh publication for an open document whose cached push diagnostics were invalidated. */
    ensureFreshDiagnostics(filePath: string): Promise<void>;
    /**
     * Wait for the server to publish diagnostics for a file.
     * Resolves as soon as textDocument/publishDiagnostics fires for the URI,
     * or after `timeoutMs` milliseconds (whichever comes first).
     * This replaces fixed-delay sleeps with a notification-driven approach.
     */
    waitForDiagnostics(filePath: string, timeoutMs?: number): Promise<void>;
    /**
     * Prepare rename (check if rename is valid)
     */
    prepareRename(filePath: string, line: number, character: number): Promise<Range | null>;
    /**
     * Rename a symbol
     */
    rename(filePath: string, line: number, character: number, newName: string, captureOpenText?: (openText: (filePath: string) => string | undefined) => void): Promise<WorkspaceEdit | null>;
    /**
     * Get code actions
     */
    codeActions(filePath: string, range: Range, diagnostics?: Diagnostic[]): Promise<CodeAction[] | null>;
    private getServerWorkspaceRoot;
    private getWorkspaceRootUri;
    private toServerUri;
    private toHostUri;
    private translateIncomingPayload;
    private translateIncomingValue;
}
/** Idle timeout: disconnect LSP clients unused for 5 minutes */
export declare const IDLE_TIMEOUT_MS: number;
/** Check for idle clients every 60 seconds */
export declare const IDLE_CHECK_INTERVAL_MS: number;
/**
 * Client manager - maintains a pool of LSP clients per workspace/server
 * with idle eviction to free resources and in-flight request protection.
 */
export declare class LspClientManager {
    private clients;
    private pendingClients;
    private clientGeneration;
    private disconnecting;
    private lastUsed;
    private inFlightCount;
    private idleDeadlines;
    private idleTimer;
    private readonly exitOnSignal;
    private cleanupHandlersRegistered;
    /**
     * @param options.exitOnSignal Off by default. When on, a signal that no other listener is left to handle
     *   is re-sent to the process so its default action ends it. Only the process owner should enable it.
     */
    constructor(options?: {
        exitOnSignal?: boolean;
    });
    /**
     * Registers the cleanup handlers once, when the first LSP server starts. Importing this module or
     * constructing a manager leaves the process signals alone, so a CLI that never starts a server keeps its own handling.
     */
    private ensureCleanupHandlers;
    /**
     * Register process exit/signal handlers to kill all spawned LSP server processes.
     * Prevents orphaned language server processes (e.g. kotlin-language-server)
     * when the MCP bridge process exits or a claude session ends.
     */
    private registerCleanupHandlers;
    private resolveDiscoveryContext;
    /**
     * Get or create a client for a file
     */
    getClientForFile(filePath: string): Promise<LspClient | null>;
    /**
     * Run a function with in-flight tracking for the client serving filePath.
     * While the function is running, the client is protected from idle eviction.
     * The lastUsed timestamp is refreshed on both entry and exit.
     */
    runWithClientLease<T>(filePath: string, fn: (client: LspClient) => Promise<T>): Promise<T>;
    private getOrCreateClient;
    private acquireClient;
    private acquireClientLease;
    private assertNotSuperseded;
    private touchClient;
    private scheduleIdleDeadline;
    private clearIdleDeadline;
    /**
     * Find the workspace root for a file
     */
    private findWorkspaceRoot;
    /**
     * Start periodic idle check
     */
    private startIdleCheck;
    /**
     * Evict clients that haven't been used within IDLE_TIMEOUT_MS.
     * Clients with in-flight requests are never evicted.
     */
    private evictIdleClients;
    private evictClientIfIdle;
    /**
     * Disconnect all clients and stop idle checking.
     * Uses Promise.allSettled so one failing disconnect doesn't block others.
     * Maps are always cleared regardless of individual disconnect failures.
     */
    disconnectAll(): Promise<void>;
    private performDisconnectAll;
    /** Expose in-flight count for testing */
    getInFlightCount(key: string): number;
    /** Expose client count for testing */
    get clientCount(): number;
    /** Trigger idle eviction manually (exposed for testing) */
    triggerEviction(): void;
}
export declare const lspClientManager: LspClientManager;
/**
 * Disconnect all LSP clients and free resources.
 * Exported for use in session-end hooks.
 */
export declare function disconnectAll(): Promise<void>;
