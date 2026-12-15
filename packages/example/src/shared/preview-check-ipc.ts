// IPC contract between the preview check window and the main process (#355).

import type { Size, StatusLogEntry } from "./preview-check";

export const PREVIEW_CHECK_CHANNEL = {
  /** main → page: the current platform, source size and preview bounds */
  config: "preview-check:config",
  /** main → page: a ForwardStatus transition or a main-side event, for the log */
  status: "preview-check:status",
  /** page → main (invoke): resize the source bridge */
  resizeSource: "preview-check:resize-source",
  /** page → main (invoke): re-register the preview with new bounds */
  setBounds: "preview-check:set-bounds",
  /** page → main (invoke): close this window and open a new one */
  reopen: "preview-check:reopen",
  /** page → main (invoke): read the config once the page has loaded */
  getConfig: "preview-check:get-config",
  /**
   * page → main (invoke): the log so far, newest first. Entries sent before
   * the page listened (the registration and its first status, which the
   * bridge reports only once) are only in here.
   */
  getLog: "preview-check:get-log",
} as const;

export interface PreviewCheckConfig {
  readonly platform: string;
  readonly source: Size;
  readonly bounds: Size;
}

/** What the preload exposes to the page as `window.previewCheck`. */
export interface PreviewCheckApi {
  getConfig(): Promise<PreviewCheckConfig>;
  getLog(): Promise<readonly StatusLogEntry[]>;
  /** Resolves to an error message when the bridge refused the size. */
  resizeSource(size: Size): Promise<string | undefined>;
  setBounds(size: Size): Promise<void>;
  reopen(): Promise<void>;
}

/** Messages the preload posts to the page. */
export type PreviewCheckMessage =
  | {
      readonly type: "preview-check-frame";
      readonly width: number;
      readonly height: number;
      readonly data: Uint8ClampedArray;
    }
  | { readonly type: "preview-check-config"; readonly config: PreviewCheckConfig }
  | { readonly type: "preview-check-status"; readonly entry: StatusLogEntry };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 8192;

/** Validates a size that arrived over IPC (untyped at the wire). */
export const toSize = (value: unknown): Size | undefined => {
  if (!isRecord(value)) return undefined;
  const { width, height } = value;
  if (!isPositiveInteger(width) || !isPositiveInteger(height)) return undefined;
  return { width, height };
};

/** Narrows a `window.postMessage` payload to a preview check message. */
export const isPreviewCheckMessage = (value: unknown): value is PreviewCheckMessage => {
  if (!isRecord(value)) return false;
  return (
    value.type === "preview-check-frame" ||
    value.type === "preview-check-config" ||
    value.type === "preview-check-status"
  );
};
