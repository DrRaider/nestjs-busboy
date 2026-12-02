---
"nestjs-busboy": patch
---

Match multer when an upload fails: a `fileFilter` or storage engine error now ends the request with that error instead of hanging it with an unhandled rejection; a text field over `limits.fieldSize` is rejected with "Field value too long" instead of being truncated silently; files already stored, a file over `limits.fileSize` and the partial file of an aborted upload are removed from disk. `FilesInterceptor` and `FileFieldsInterceptor` now enforce `maxCount` when files arrive faster than they are stored.
