import { readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { request, spec } from "pactum";
import { abortedDir, maxCountDir, truncatedDir } from "./app/app.controller";
import { AppModule } from "./app/app.module";

// Behaviours multer has and a busboy rewrite must keep: errors raised while a file
// streams end the request, limits are enforced, and a failed upload leaves no file.
describe("Multer parity - Fastify", () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const modRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = modRef.createNestApplication(new FastifyAdapter());
    await app.listen(0);
    baseUrl = (await app.getUrl()).replace("[::1]", "localhost");
    request.setBaseUrl(baseUrl);
  });

  afterAll(async () => {
    await app.close();
    await rm(truncatedDir, { recursive: true, force: true });
    await rm(maxCountDir, { recursive: true, force: true });
    await rm(abortedDir, { recursive: true, force: true });
  });

  it("fileFilter error ends the request with that error", async () => {
    await spec()
      .post("/filter-error")
      .withFile("file", join(process.cwd(), "package.json"))
      .expectStatus(400)
      .expectJsonMatch({ message: "bad type" })
      .toss();
  });

  it("storage engine error ends the request with that error", async () => {
    await spec()
      .post("/storage-error")
      .withFile("file", join(process.cwd(), "package.json"))
      .expectStatus(400)
      .expectJsonMatch({ message: "storage down" })
      .toss();
  });

  it("field value over limits.fieldSize is rejected, not truncated", async () => {
    await spec()
      .post("/field-value-limit")
      .withMultiPartFormData("name", "longer than five bytes")
      .expectStatus(400)
      .expectJsonMatch({ message: "Field value too long" })
      .toss();
  });

  it("file over limits.fileSize is rejected and removed from disk", async () => {
    await spec()
      .post("/truncated")
      .withFile("file", join(process.cwd(), "package.json"))
      .expectStatus(413)
      .toss();
    expect(await readdir(truncatedDir)).toEqual([]);
  });

  it.each(["memory", "disk"])(
    "second file over maxCount is rejected (%s storage)",
    async (storage) => {
      await spec()
        .post(`/max-count-${storage}`)
        .withFile("file", join(process.cwd(), "package.json"))
        .withFile("file", join(process.cwd(), "biome.json"))
        .expectStatus(400)
        .expectJsonMatch({ message: "Too many files" })
        .toss();
      expect(await readdir(maxCountDir)).toEqual([]);
    },
  );

  it("upload aborted by the client removes its partial file", async () => {
    const boundary = "abortboundary";
    const req = httpRequest(`${baseUrl}/aborted`, {
      method: "POST",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": "10000000",
      },
    });
    req.on("error", () => {});
    req.write(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n` +
        `Content-Type: text/plain\r\n\r\n${"a".repeat(100_000)}`,
    );
    // The file exists on disk while the upload streams...
    await vi.waitFor(async () => expect(await readdir(abortedDir)).toHaveLength(1));
    req.destroy();
    // ...and is gone once the client has gone away.
    await vi.waitFor(async () => expect(await readdir(abortedDir)).toEqual([]));
  });
});
