export {};
declare global {
  type DesktopDocument =
    | { kind: "package"; bytes: Uint8Array; fileName: string; token: string }
    | { kind: "json"; text: string; fileName: string; token: string };
  /** One "@aero" line from tools/colmap/reconstruct-sparse.py --progress. */
  type ReconstructionProgress = {
    stage: "load" | "extract" | "match" | "map" | "done";
    total?: number;
    /** Sent with "match": where feature matching runs. */
    device?: "cuda" | "cpu";
    registered?: number;
    points3D?: number;
    /** The model so far as [x, y, z, r, g, b] rows in Aero coordinates; null until it can be aligned. */
    cloud?: number[][] | null;
  };
  type RecentProject = {
    id: string;
    name: string;
    fileName: string;
    folder: string;
    openedAt: number;
    missing: boolean;
  };
  interface Window {
    p15Desktop?: {
      platform: string;
      openFile(
        kind: "project" | "plan",
      ): Promise<{ text: string; token: string } | null>;
      acceptOpen(token: string): Promise<void>;
      resetDocument(): Promise<void>;
      /** Open an .aeproj package (or a legacy .json project). */
      openProject(): Promise<DesktopDocument | null>;
      openRecent(id: string): Promise<DesktopDocument>;
      /** Make the opened file the current document once its content passed validation. */
      acceptProject(token: string, name: string): Promise<{ fileName: string | null }>;
      savePackage(request: { name: string; bytes: Uint8Array; saveAs?: boolean }): Promise<{ fileName: string } | null>;
      recentProjects(): Promise<RecentProject[]>;
      removeRecent(id: string): Promise<void>;
      /** Ask for a parent folder and create a new photo package folder inside it. */
      captureBegin(name: string): Promise<{ token: string; folderName: string } | null>;
      captureWrite(token: string, path: string, bytes: Uint8Array): Promise<void>;
      captureEnd(token: string, reveal: boolean, completed?: boolean): Promise<void>;
      captureCapabilities(): Promise<{ plan: boolean; sparse: boolean }>;
      capturePlan(request: { obj: string; start: number[]; coverage: number; demoLimits: boolean }): Promise<{ text?: string; error?: string }>;
      captureReconstruct(token: string): Promise<{ text?: string; error?: string }>;
      /** Progress of the running captureReconstruct; returns a function that unsubscribes. */
      onCaptureProgress(callback: (progress: ReconstructionProgress) => void): () => void;
      saveFile(request: {
        kind: "project" | "export";
        name: string;
        text: string;
        saveAs?: boolean;
      }): Promise<{ name: string } | null>;
      onCommand(
        callback: (
          command:
            "new" | "open" | "save" | "saveAs" | "help" | "undo" | "redo",
        ) => void,
      ): () => void;
    };
  }
}
