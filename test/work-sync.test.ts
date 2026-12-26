import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryFs } from "unkernel/web";
import { WorkMirror, revision } from "../src/web/work-sync.js";
import { api, WorkConflict } from "../src/web/api.js";
import { changeWorkFile, fileRevision } from "../src/server/work-files.js";

test("editor and uploads share a revision lock, preserve mode and reject stale changes", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "work-test-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const file = path.join(dir, "boot.sh");
  const bytes = Buffer.from("hello");
  await writeFile(file,bytes,{mode:0o700});
  assert.equal(await revision(bytes),fileRevision(bytes));
  const results = await Promise.allSettled(["one","two"].map(text =>
    changeWorkFile(file,Buffer.from(text),fileRevision(bytes))));
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  await assert.rejects(changeWorkFile(file,null,fileRevision(bytes)), /changed elsewhere/);
  await assert.rejects(changeWorkFile(file,bytes,"new"), /changed elsewhere/);
  assert.equal((await stat(file)).mode & 0o777,0o700);
  assert.equal((await readFile(file)).length,3);
});

test("browser /work pulls editor changes, pushes deltas, retries errors, keeps both versions and survives restart", async t => {
  const files = new Map<string, Buffer>();
  let offline = false, uploads = 0;
  t.mock.method(api,"listFiles",async ()=>({files:[...files].map(([path, bytes])=>({path,size:bytes.length,type:"file"}))}));
  t.mock.method(globalThis,"fetch",async (url:string)=>new Response(files.get(new URL(url,"http://test").searchParams.get("path")!)!));
  t.mock.method(api,"uploadFile",async (_:string,path:string,file:Blob,expected:string)=>{
    if (offline) throw new Error("offline");
    const old = files.get(path);
    if (expected !== (old ? fileRevision(old) : "new")) throw new WorkConflict();
    files.set(path, Buffer.from(await file.arrayBuffer()));
    uploads++;
  });
  t.mock.method(api,"deleteFile",async (_:string,path:string,expected:string)=>{
    assert.equal(fileRevision(files.get(path)!),expected);
    files.delete(path);
  });
  const fs = new MemoryFs();
  const m = new WorkMirror("id",fs);
  await m.sync(true);
  files.set("editor",Buffer.from("42"));
  await m.sync(true);
  assert.equal(fs.readText("/editor"),"42");
  fs.writeFile("/guest","ok");
  offline=true;
  await assert.rejects(m.sync(),/offline/);
  offline=false;
  await m.sync(true);
  assert.equal(uploads,1);
  assert.equal(files.get("guest")?.toString(),"ok");
  files.set("editor",Buffer.from("43"));
  fs.writeFile("/editor","44");
  const [copy] = await m.sync();
  assert.equal(fs.readText("/editor"),"43");
  assert.equal(fs.readText("/"+copy),"44");
  fs.rm("/guest");
  await m.sync();
  assert.ok(!files.has("guest"));
  files.delete("editor");
  await m.sync(true);
  assert.ok(!fs.exists("/editor"));
  const reboot = new MemoryFs();
  await new WorkMirror("id",reboot).sync(true);
  assert.equal(reboot.readText("/"+copy),"44");
});

test("Cloudron maintenance HTML is never treated as instance JSON or a confirmed upload", async t => {
  const html = "<html>Starting</html>";
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(html, {headers:{"content-type":"text/html"}}));
  await assert.rejects(api.listInstances(), /temporarily unavailable/);
  assert.equal(fetchMock.mock.calls[0].arguments[1]?.cache, "no-store");
  await assert.rejects(api.uploadFile("id","file",new Blob(["test"])), /not confirmed/);
  fetchMock.mock.mockImplementation(async () => Response.json({instances:[]}));
  assert.deepEqual(await api.listInstances(), {instances:[]});
});
