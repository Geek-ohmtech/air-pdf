export interface RecentItem { path: string; at: number }
export interface OpenedFile { name: string; bytes: Uint8Array; path?: string; handle?: any; /** 이미 아는 열기 암호 (암호 문서에서 뽑은 페이지를 새 탭으로 열 때) */ password?: string }
export interface SavedTarget { name: string; path?: string; handle?: any }
export type BatchMode = 'merge' | 'split' | 'to-images' | 'to-pdf' | 'batch' | 'printed';
export interface Batch { mode: BatchMode | null; files: OpenedFile[] }
export interface UpdateInfo { version: string; notes: string; install(progress: (done: number, total: number) => void): Promise<void> }
export interface Platform {
  kind: 'web' | 'desktop';
  /** 설치판이 도는 운영체제 */
  os?: 'windows' | 'mac' | 'linux';
  pickPdfs(multiple?: boolean): Promise<OpenedFile[]>;
  /** 원래 자리에 덮어쓰기. 할 수 없으면 false (→ 다른 이름으로 저장) */
  saveInPlace(file: SavedTarget, bytes: Uint8Array): Promise<boolean>;
  saveAs(suggestedName: string, bytes: Uint8Array, kind?: FileKind): Promise<SavedTarget | null>;
  pickImages(): Promise<File[]>;
  /** 설치된 글꼴 (TrueType만) */
  listFonts(): Promise<{ family: string; path: string; index: number; korean: boolean }[]>;
  fontBytes(path: string): Promise<Uint8Array>;
  /** 실행할 때 받은 파일 (탐색기 메뉴로 실행했으면 mode가 있다) */
  initialFiles(): Promise<Batch>;
  onExternalOpen(cb: (b: Batch) => void): void;
  /** 설치판: 창에 파일을 끌어 올 때 (화면 좌표는 CSS 픽셀) */
  onFileDrag?(cb: (e: { type: 'over' | 'drop' | 'leave'; x: number; y: number; paths: string[] }) => void): void;
  /** 여러 파일을 폴더에 저장 (데스크톱) */
  pickFolder?(): Promise<string | null>;
  writeInFolder?(dir: string, name: string, bytes: Uint8Array): Promise<string>;
  reveal?(path: string): void;
  /** 기본 PDF 프로그램: 지금 상태(알 수 없으면 null)와 지정하기 */
  defaultApp?: { status(): Promise<boolean | null>; make(): Promise<void> };
  /** Windows 프린터 목록의 'Air PDF' (supported: 설치판이라 쓸 수 있음) */
  printer?: { status(): Promise<{ supported: boolean; installed: boolean }>; set(on: boolean): Promise<boolean> };
  version?(): Promise<string>;
  /** 설치판: 창 테두리를 앱이 직접 그린다 (최소화·최대화·닫기) */
  /** 설치판: 탭을 다른 창으로 옮기기 (떼어 내기·합치기) */
  tabs?: {
    label: string;
    put(meta: any, bytes: Uint8Array): Promise<number>;
    take(id: number): Promise<{ meta: any; bytes: Uint8Array }>;
    windowAt(screenX: number, screenY: number): Promise<string | null>;
    sendTo(label: string, id: number): Promise<void>;
    newWindow(id: number, screenX: number, screenY: number, w: number, h: number): Promise<void>;
    onIncoming(cb: (id: number) => void): void;
  };
  win?: { minimize(): void; toggleMaximize(): void; close(): void; isMaximized(): Promise<boolean>; onResized(cb: () => void): void };
  checkUpdate?(): Promise<UpdateInfo | null>;
  readPath(path: string): Promise<OpenedFile>;
  /** 최근 문서 (새것부터). at: 마지막으로 연 때(ms) */
  recent(): RecentItem[];
  addRecent(path: string): void;
  setRecent(list: RecentItem[]): void;
  setTitle(title: string): void;
  openUrl(url: string): void;
  onCloseRequest(cb: () => Promise<boolean>): void;
  toggleFullscreen(): Promise<void>;
  /** 전체 화면이 바뀔 때 (켜졌는지) */
  onFullscreen?(cb: (on: boolean) => void): void;
}
export type FileKind = 'pdf' | 'png' | 'jpg' | 'zip';
export const KINDS: Record<FileKind, { mime: string; ext: string[]; label: string }> = {
  pdf: { mime: 'application/pdf', ext: ['pdf'], label: 'PDF 문서' }, png: { mime: 'image/png', ext: ['png'], label: 'PNG 이미지' },
  jpg: { mime: 'image/jpeg', ext: ['jpg', 'jpeg'], label: 'JPEG 이미지' }, zip: { mime: 'application/zip', ext: ['zip'], label: 'ZIP 압축 파일' },
};
export const baseName = (p: string) => p.split(/[\\/]/).pop() || p;
