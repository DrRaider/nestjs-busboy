import type { Readable } from "node:stream";
import { Busboy, type BusboyHeaders } from "@fastify/busboy";
import type { BusboyOptions, MulterFile, StorageEngine } from "../interfaces";
import { diskStorage } from "../storage/disk.storage";
import { memoryStorage } from "../storage/memory.storage";
import { busboyExceptions } from "./busboy.constants";

export type ParseMode = "single" | "array" | "fields" | "any" | "none";

export interface ParseConstraints {
  fieldName?: string;
  maxCount?: number;
  uploadFields?: Array<{ name: string; maxCount?: number }>;
}

export function getStream(req: any): Readable {
  // Fastify: our content-type parser stores the raw payload on req.rawMultipartStream
  // to avoid polluting req.body with a stream that has circular references.
  if (req.rawMultipartStream != null && typeof req.rawMultipartStream.pipe === "function") {
    return req.rawMultipartStream as Readable;
  }
  // Express: req IS the IncomingMessage stream
  // Fastify (no parser registered): req.raw is the IncomingMessage
  return (req as any).raw ?? req;
}

export function resolveStorage(options: BusboyOptions): StorageEngine {
  if (options.storage) return options.storage;
  if (options.dest) return diskStorage({ destination: options.dest });
  return memoryStorage();
}

export function parseMultipart(
  req: any,
  options: BusboyOptions,
  mode: ParseMode,
  constraints: ParseConstraints = {},
): Promise<{ files: MulterFile[]; body: Record<string, string | string[]> }> {
  return new Promise((resolve, reject) => {
    const stream = getStream(req);
    const headers = req.headers as BusboyHeaders;
    const storage = resolveStorage(options);

    const bb = new Busboy({
      headers,
      limits: options.limits,
      preservePath: options.preservePath,
    });

    const files: MulterFile[] = [];
    // Every file the storage engine kept, truncated ones included, so that a failed
    // upload removes all of them (multer does the same).
    const stored: MulterFile[] = [];
    const fileStreams = new Set<Readable>();
    // Files let through per field, counted when they arrive: counting stored files
    // let a second file in while the first one was still being written (multer
    // counts the same way, before fileFilter).
    const accepted = new Map<string, number>();
    const body: Record<string, string | string[]> = {};
    const pending: Promise<void>[] = [];
    let firstError: Error | null = null;
    let settled = false;

    const fail = (err: Error) => {
      firstError ??= err;
    };

    const removeStored = () =>
      Promise.all(
        stored.map(
          (file) =>
            new Promise<void>((res) => {
              // A cleanup failure must not hide the upload error.
              storage._removeFile(req, file, () => res());
            }),
        ),
      );

    const settle = async () => {
      if (settled) return;
      settled = true;
      await Promise.all(pending);
      if (firstError) {
        await removeStored();
        reject(firstError);
      } else {
        resolve({ files, body });
      }
    };

    // The client went away (or the source failed) before the body ended: busboy will
    // never emit "finish", so end every file stream still in flight and settle now.
    const abort = (err: Error) => {
      if (settled) return;
      fail(err);
      stream.unpipe(bb);
      for (const fileStream of fileStreams) fileStream.destroy(err);
      void settle();
    };

    // Populate req.body incrementally so that destination/filename callbacks
    // in DiskStorage can access fields that were parsed before the file part.
    req.body = body;

    // @fastify/busboy file event: (fieldname, stream, filename, encoding, mimeType)
    bb.on(
      "file",
      (
        fieldname: string,
        fileStream: Readable,
        originalname: string,
        encoding: string,
        mimetype: string,
      ) => {
        // none mode: reject any file
        if (mode === "none") {
          fileStream.resume();
          fail(new Error(busboyExceptions.LIMIT_UNEXPECTED_FILE));
          return;
        }

        // single/array mode: only accept the specified field
        if (
          (mode === "single" || mode === "array") &&
          constraints.fieldName != null &&
          fieldname !== constraints.fieldName
        ) {
          fileStream.resume();
          fail(new Error(busboyExceptions.LIMIT_UNEXPECTED_FILE));
          return;
        }

        // array mode: check maxCount
        if (mode === "array" && constraints.maxCount != null) {
          if ((accepted.get(fieldname) ?? 0) >= constraints.maxCount) {
            fileStream.resume();
            fail(new Error(busboyExceptions.LIMIT_FILE_COUNT));
            return;
          }
        }

        // fields mode: validate against uploadFields list
        if (mode === "fields" && constraints.uploadFields) {
          const fieldDef = constraints.uploadFields.find((f) => f.name === fieldname);
          if (!fieldDef) {
            fileStream.resume();
            fail(new Error(busboyExceptions.LIMIT_UNEXPECTED_FILE));
            return;
          }
          if (fieldDef.maxCount != null) {
            if ((accepted.get(fieldname) ?? 0) >= fieldDef.maxCount) {
              fileStream.resume();
              fail(new Error(busboyExceptions.LIMIT_FILE_COUNT));
              return;
            }
          }
        }

        accepted.set(fieldname, (accepted.get(fieldname) ?? 0) + 1);
        const fileInfo = { fieldname, originalname, encoding, mimetype };
        fileStreams.add(fileStream);

        const processFile = async (): Promise<void> => {
          // Apply file filter
          if (options.fileFilter) {
            const accepted = await new Promise<boolean>((res, rej) => {
              options.fileFilter?.(req, fileInfo as any, (err, accept) => {
                if (err) rej(err);
                else res(accept);
              });
            });
            if (!accepted) {
              fileStream.resume();
              return;
            }
          }

          const storedInfo = await new Promise<Partial<MulterFile>>((res, rej) => {
            storage._handleFile(req, { ...fileInfo, stream: fileStream }, (err, info) => {
              if (err) rej(err);
              else res(info ?? {});
            });
          });

          const file = { ...fileInfo, size: storedInfo.size ?? 0, ...storedInfo } as MulterFile;
          stored.push(file);

          // Check if file was truncated due to fileSize limit
          if ((fileStream as any).truncated) {
            fail(new Error(busboyExceptions.LIMIT_FILE_SIZE));
            return;
          }

          files.push(file);
        };

        pending.push(
          processFile()
            .catch((err: Error) => {
              fail(err);
              // Drain what is left of the file, or busboy stalls and never finishes.
              fileStream.resume();
            })
            .finally(() => fileStreams.delete(fileStream)),
        );
      },
    );

    bb.on(
      "field",
      // @fastify/busboy multipart: (fieldname, value, fieldnameTruncated (always false), valueTruncated)
      (fieldname: string, value: string, _fieldnameTruncated: boolean, valueTruncated: boolean) => {
        if (valueTruncated) {
          fail(new Error(busboyExceptions.LIMIT_FIELD_VALUE));
          return;
        }
        if (Object.hasOwn(body, fieldname)) {
          const existing = body[fieldname];
          if (Array.isArray(existing)) {
            existing.push(value);
          } else {
            body[fieldname] = [existing as string, value];
          }
        } else {
          body[fieldname] = value;
        }
      },
    );

    bb.on("filesLimit", () => {
      fail(new Error(busboyExceptions.LIMIT_FILE_COUNT));
    });

    bb.on("fieldsLimit", () => {
      fail(new Error(busboyExceptions.LIMIT_FIELD_COUNT));
    });

    bb.on("partsLimit", () => {
      fail(new Error(busboyExceptions.LIMIT_PART_COUNT));
    });

    bb.on("error", (err: Error) => {
      abort(err);
    });

    bb.on("finish", () => {
      void settle();
    });

    stream.on("error", abort);
    stream.on("close", () => {
      if (!stream.readableEnded) abort(new Error("Request aborted"));
    });

    stream.pipe(bb);
  });
}
