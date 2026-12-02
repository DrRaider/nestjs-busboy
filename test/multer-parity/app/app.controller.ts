import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BadRequestException,
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor, type StorageEngine } from "../../../src";

export const truncatedDir = mkdtempSync(join(tmpdir(), "busboy-truncated-"));
export const abortedDir = mkdtempSync(join(tmpdir(), "busboy-aborted-"));

// Fails without reading the file stream, like a storage backend that is down.
const failingStorage: StorageEngine = {
  _handleFile: (_req, _file, callback) => callback(new BadRequestException("storage down")),
  _removeFile: (_req, _file, callback) => callback(null),
};

@Controller()
export class AppController {
  @Post("filter-error")
  @UseInterceptors(
    FileInterceptor("file", {
      fileFilter: (_req, _file, callback) => callback(new BadRequestException("bad type"), false),
    }),
  )
  filterError() {
    return { reached: true };
  }

  @Post("storage-error")
  @UseInterceptors(FileInterceptor("file", { storage: failingStorage }))
  storageError() {
    return { reached: true };
  }

  @Post("field-value-limit")
  @UseInterceptors(FileInterceptor("file", { limits: { fieldSize: 5 } }))
  fieldValueLimit() {
    return { reached: true };
  }

  @Post("truncated")
  @UseInterceptors(FileInterceptor("file", { dest: truncatedDir, limits: { fileSize: 10 } }))
  truncated() {
    return { reached: true };
  }

  @Post("aborted")
  @UseInterceptors(FileInterceptor("file", { dest: abortedDir }))
  aborted(@UploadedFile() file: unknown) {
    return { reached: !!file };
  }
}
