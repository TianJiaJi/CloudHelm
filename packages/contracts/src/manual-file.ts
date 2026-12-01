export interface ManualFilePath { hostId: string; path: string }
export interface ManualFileView { id: string; path: string; text: string; writable: boolean; reason?: string }
export type ManualFileUnavailableReason = 'binary' | 'non-utf8' | 'too-large' | 'not-regular' | 'permission-denied';
export type ManualFileOpenResult = { status: 'opened'; file: ManualFileView }
  | { status: 'unavailable'; path: string; reason: ManualFileUnavailableReason }
  | { status: 'canceled' };
export type ManualFileChange =
  | { kind: 'mkdir' | 'create' | 'delete'; path: string }
  | { kind: 'move'; path: string; destination: string };
export type ManualFileRequest = ManualFileChange & { hostId: string };
export interface ManualFileSave { id: string; text: string }
