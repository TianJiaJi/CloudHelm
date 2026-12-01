export interface ManualSftpUploadRequest { hostId: string; directory: string }
export interface ManualSftpUploadFile {
  name: string;
  status: 'uploaded' | 'exists' | 'local-file-error' | 'permission-denied' | 'unconfirmed';
}
export type ManualSftpUploadResult = { status: 'canceled' }
  | { status: 'finished'; directory: string; files: ManualSftpUploadFile[]; stopped: boolean };
