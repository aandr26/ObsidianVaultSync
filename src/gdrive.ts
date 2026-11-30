import { requestUrl, RequestUrlParam, RequestUrlResponse } from "obsidian";
import { GoogleAuthClient } from "./auth";
import { RemoteFileInfo } from "./types";

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
const FILE_FIELDS = "id,name,mimeType,md5Checksum,modifiedTime,size,parents";

interface DriveFileResource {
  id: string;
  name: string;
  mimeType: string;
  md5Checksum?: string;
  modifiedTime?: string;
  size?: string;
  parents?: string[];
}

function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function guessMimeType(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "md":
      return "text/markdown";
    case "txt":
      return "text/plain";
    case "json":
    case "canvas":
      return "application/json";
    case "css":
      return "text/css";
    case "js":
      return "application/javascript";
    case "html":
    case "htm":
      return "text/html";
    case "csv":
      return "text/csv";
    case "svg":
      return "image/svg+xml";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
    case "m4a":
      return "audio/mp4";
    case "ogg":
      return "audio/ogg";
    case "mp4":
      return "video/mp4";
    case "webm":
      return "video/webm";
    default:
      return "application/octet-stream";
  }
}

function buildMultipartRelatedBody(
  metadata: Record<string, unknown>,
  content: ArrayBuffer,
  mimeType: string
): { body: ArrayBuffer; contentType: string } {
  const boundary = `obsidian_gdrive_sync_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const encoder = new TextEncoder();

  const headerPart = encoder.encode(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`
  );
  const contentBytes = new Uint8Array(content);
  const footerPart = encoder.encode(`\r\n--${boundary}--`);

  const combined = new Uint8Array(headerPart.length + contentBytes.length + footerPart.length);
  combined.set(headerPart, 0);
  combined.set(contentBytes, headerPart.length);
  combined.set(footerPart, headerPart.length + contentBytes.length);

  return {
    body: combined.buffer,
    contentType: `multipart/related; boundary=${boundary}`
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GoogleDriveClient {
  private folderCache = new Map<string, string>();

  constructor(private auth: GoogleAuthClient) {}

  clearFolderCache(): void {
    this.folderCache.clear();
  }

  private async authedRequest(
    param: Omit<RequestUrlParam, "throw">,
    maxRetries = 3
  ): Promise<RequestUrlResponse> {
    let attempt = 0;
    while (true) {
      const token = await this.auth.getValidAccessToken();
      const response = await requestUrl({
        ...param,
        headers: {
          ...(param.headers ?? {}),
          Authorization: `Bearer ${token}`
        },
        throw: false
      });

      if (response.status >= 200 && response.status < 300) {
        return response;
      }

      const retryable = response.status === 429 || (response.status >= 500 && response.status < 600);
      if (retryable && attempt < maxRetries) {
        attempt++;
        const delayMs = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
        await sleep(delayMs);
        continue;
      }

      const errMsg =
        response.json?.error?.message ||
        response.json?.error_description ||
        response.text ||
        `HTTP ${response.status}`;
      throw new Error(`Google Drive API error (${response.status}): ${errMsg}`);
    }
  }

  async verifyFolderExists(folderId: string): Promise<boolean> {
    if (!folderId) return false;
    try {
      const res = await this.authedRequest({
        url: `${DRIVE_API_BASE}/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed`,
        method: "GET"
      });
      return res.json?.mimeType === FOLDER_MIME_TYPE && res.json?.trashed !== true;
    } catch {
      return false;
    }
  }

  async findChildFolder(parentId: string, name: string): Promise<string | null> {
    const cacheKey = `${parentId}/${name}`;
    const cached = this.folderCache.get(cacheKey);
    if (cached) return cached;

    const q =
      `'${escapeDriveQuery(parentId)}' in parents and ` +
      `name = '${escapeDriveQuery(name)}' and ` +
      `mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`;

    const params = new URLSearchParams({
      q,
      fields: "files(id,name)",
      pageSize: "10",
      spaces: "drive"
    });

    const res = await this.authedRequest({
      url: `${DRIVE_API_BASE}/files?${params.toString()}`,
      method: "GET"
    });

    const files: DriveFileResource[] = res.json?.files ?? [];
    if (files.length > 0) {
      this.folderCache.set(cacheKey, files[0].id);
      return files[0].id;
    }
    return null;
  }

  async createFolder(parentId: string, name: string): Promise<string> {
    const res = await this.authedRequest({
      url: `${DRIVE_API_BASE}/files?fields=id,name`,
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8"
      },
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME_TYPE,
        parents: [parentId]
      })
    });

    const id: string = res.json.id;
    this.folderCache.set(`${parentId}/${name}`, id);
    return id;
  }

  async ensureChildFolder(parentId: string, name: string): Promise<string> {
    const existing = await this.findChildFolder(parentId, name);
    if (existing) return existing;
    return this.createFolder(parentId, name);
  }

  /**
   * Ensures a slash-delimited folder path (e.g. "ObsidianSync/Reading Notes")
   * exists starting from Google Drive "root" (or a given baseFolderId).
   */
  async ensureFolderPath(folderPath: string, baseFolderId = "root"): Promise<string> {
    const segments = folderPath
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);

    let currentId = baseFolderId;
    for (const seg of segments) {
      currentId = await this.ensureChildFolder(currentId, seg);
    }
    return currentId;
  }

  /**
   * Lists all non-trashed files recursively under rootFolderId.
   * Returns a map of relative path -> RemoteFileInfo, plus a folder path -> folderId map.
   */
  async listAllFilesRecursive(
    rootFolderId: string
  ): Promise<{ files: Map<string, RemoteFileInfo>; folders: Map<string, string> }> {
    const files = new Map<string, RemoteFileInfo>();
    const folders = new Map<string, string>();
    folders.set("", rootFolderId);

    const queue: Array<{ folderId: string; prefix: string }> = [
      { folderId: rootFolderId, prefix: "" }
    ];

    while (queue.length > 0) {
      const current = queue.shift()!;
      let pageToken: string | undefined;

      do {
        const q = `'${escapeDriveQuery(current.folderId)}' in parents and trashed = false`;
        const params = new URLSearchParams({
          q,
          fields: `nextPageToken,files(${FILE_FIELDS})`,
          pageSize: "1000",
          spaces: "drive"
        });
        if (pageToken) {
          params.set("pageToken", pageToken);
        }

        const res = await this.authedRequest({
          url: `${DRIVE_API_BASE}/files?${params.toString()}`,
          method: "GET"
        });

        const batch: DriveFileResource[] = res.json?.files ?? [];
        for (const item of batch) {
          const relPath = current.prefix ? `${current.prefix}/${item.name}` : item.name;

          if (item.mimeType === FOLDER_MIME_TYPE) {
            folders.set(relPath, item.id);
            this.folderCache.set(`${current.folderId}/${item.name}`, item.id);
            queue.push({ folderId: item.id, prefix: relPath });
          } else if (item.mimeType.startsWith("application/vnd.google-apps.")) {
            // Skip native Google Docs/Sheets/Slides (not binary vault files)
            continue;
          } else {
            const modifiedTime = item.modifiedTime ?? new Date().toISOString();
            const info: RemoteFileInfo = {
              id: item.id,
              name: item.name,
              path: relPath,
              mimeType: item.mimeType,
              md5Checksum: item.md5Checksum ?? "",
              modifiedTime,
              modifiedTimeMs: Date.parse(modifiedTime) || 0,
              size: item.size ? Number(item.size) : 0,
              parentId: current.folderId
            };

            // If duplicate filenames exist in the same Drive folder, prefer the newest
            const existing = files.get(relPath);
            if (!existing || info.modifiedTimeMs >= existing.modifiedTimeMs) {
              files.set(relPath, info);
            }
          }
        }

        pageToken = res.json?.nextPageToken;
      } while (pageToken);
    }

    return { files, folders };
  }

  async uploadNewFile(
    parentId: string,
    fileName: string,
    relPath: string,
    content: ArrayBuffer
  ): Promise<RemoteFileInfo> {
    const mimeType = guessMimeType(relPath);
    const { body, contentType } = buildMultipartRelatedBody(
      {
        name: fileName,
        parents: [parentId]
      },
      content,
      mimeType
    );

    const res = await this.authedRequest({
      url: `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`,
      method: "POST",
      headers: {
        "Content-Type": contentType
      },
      body
    });

    const item: DriveFileResource = res.json;
    const modifiedTime = item.modifiedTime ?? new Date().toISOString();
    return {
      id: item.id,
      name: item.name,
      path: relPath,
      mimeType: item.mimeType,
      md5Checksum: item.md5Checksum ?? "",
      modifiedTime,
      modifiedTimeMs: Date.parse(modifiedTime) || Date.now(),
      size: item.size ? Number(item.size) : content.byteLength,
      parentId
    };
  }

  async updateFileContent(
    fileId: string,
    relPath: string,
    parentId: string,
    content: ArrayBuffer
  ): Promise<RemoteFileInfo> {
    const mimeType = guessMimeType(relPath);
    const res = await this.authedRequest({
      url: `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=${encodeURIComponent(FILE_FIELDS)}`,
      method: "PATCH",
      headers: {
        "Content-Type": mimeType
      },
      body: content
    });

    const item: DriveFileResource = res.json;
    const modifiedTime = item.modifiedTime ?? new Date().toISOString();
    return {
      id: item.id,
      name: item.name,
      path: relPath,
      mimeType: item.mimeType,
      md5Checksum: item.md5Checksum ?? "",
      modifiedTime,
      modifiedTimeMs: Date.parse(modifiedTime) || Date.now(),
      size: item.size ? Number(item.size) : content.byteLength,
      parentId
    };
  }

  async downloadFile(fileId: string): Promise<ArrayBuffer> {
    const res = await this.authedRequest({
      url: `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`,
      method: "GET"
    });
    return res.arrayBuffer;
  }

  async trashFile(fileId: string): Promise<void> {
    await this.authedRequest({
      url: `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`,
      method: "PATCH",
      headers: {
        "Content-Type": "application/json; charset=UTF-8"
      },
      body: JSON.stringify({ trashed: true })
    });
  }
}
