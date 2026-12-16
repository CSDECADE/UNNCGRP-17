export {};
declare global {
  type DesktopDocument =
    | { kind: "package"; bytes: Uint8Array; fileName: string; token: string }
    | { kind: "json"; text: string; fileName: string; token: string };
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
      captureReuse(token: string, request: {
        crs: object; reference: object; frames: { viewpointId: string; droneId: string; file: string; center: number[]; qvec: number[]; camera: object }[];
      }): Promise<{ viewpointId: string; position: number[]; gps: { lat: number; lon: number; alt: number }; positionSigma: number[] }[] | null>;
      captureWrite(token: string, path: string, bytes: Uint8Array): Promise<void>;
      captureEnd(token: string, reveal: boolean, completed?: boolean): Promise<void>;
      captureCapabilities(): Promise<{ plan: boolean; sparse: boolean; gapPlan: boolean }>;
      capturePlan(request: { obj: string; flights: { start: number[]; goal: number[] }[]; coverage: number; demoLimits: boolean;
        infillSeconds?: number; fleetFovFloor?: number; fixedShots?: { position: number[]; target: number[]; fov: number }[][] }): Promise<{ text?: string; error?: string }>;
      captureGapPlan(request: Parameters<NonNullable<Window["p15Desktop"]>["capturePlan"]>[0] & {
        gapCapture: { width: number; height: number; maxShots: number };
      }): Promise<{ text?: string; error?: string; canceled?: boolean;
        gaps?: { missing: number; cells: number; submitted: number; scoped?: number } }>;
      captureReconstruct(token: string): Promise<{ text?: string; error?: string }>;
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
