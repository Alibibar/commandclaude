import { claudeEvents } from "../src/drivers/claude-events.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildClaudeArgs, claudeInput } from "../src/drivers/claude.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";

const request = {jobId: "1", kind: "send", cwd: ".", prompt: "你好", permissionMode: "inherit", extraArgs: []} as const;

test("Claude keeps transport and permission options under driver control", () => {
  const req = {...request, extraArgs: []};
  assert.ok(!buildClaudeArgs(req).includes("--permission-mode"));
  assert.throws(() => buildClaudeArgs({...req, resume: true}));

  assert.throws(() => buildClaudeArgs({...req, permissionMode:"read-only", extraArgs:["--dangerously-skip-permissions"]}));
  assert.deepEqual(buildClaudeArgs({...req, model:"sonnet", reasoningEffort:"high", permissionMode:"workspace-write"}).slice(-6),
    ["--model","sonnet","--effort","high","--permission-mode","acceptEdits"]);
});

test("Claude stdin contains image bytes and Unicode prompt", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"cc-img-"));
  t.after(() => fs.rmSync(dir,{recursive:true}));
  const file = path.join(dir,"image.png");
  fs.writeFileSync(file,"sample");
  const blocks = JSON.parse(claudeInput({...request,extraArgs:[],images:[file]})).message.content;
  assert.equal(blocks[0].source.data, Buffer.from("sample").toString("base64"));
  assert.equal(blocks[1].text,"你好");
});

test("Claude records edits, failed commands and failure results without thinking blocks", () => {
  const parser = new JsonlStreamParser();
  const feed = claudeEvents(line => parser.parseLine(line));
  feed(JSON.stringify({type:"assistant",message:{content:[{type:"thinking",thinking:"private"},
    {type:"tool_use",id:"1",name:"Bash",input:{command:"npm test"}},
    {type:"tool_use",id:"2",name:"Edit",input:{file_path:"a.ts"}}]}}));
  feed(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:"1",is_error:true,content:"Exit code 2"},
    {type:"tool_result",tool_use_id:"2"}]}}));
  feed(JSON.stringify({type:"result",subtype:"error_max_turns",errors:["limit"]}));
  const snap = parser.getSnapshot();
  assert.deepEqual(snap.commandsRun,["npm test (exit 2)"]);
  assert.deepEqual(snap.filesTouched,["a.ts"]);
  assert.deepEqual(snap.errors,["limit"]);
  assert.ok(snap.turnFailed);
  assert.ok(!JSON.stringify(snap).includes("private"));
});

test("default MCP worker uses Claude stream-json, resumes, reviews and reports per-turn cache", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"cc-claude-"));
  const bin = path.join(dir,"fake claude");
  fs.writeFileSync(bin,`#!/usr/bin/env node
import assert from "node:assert/strict";
const args = process.argv.slice(2);
const id = "bf345ec5-6fc1-4cf0-b86e-3d131b590f4b";
const resume = args.includes("--resume");
if (resume) assert.equal(args[args.indexOf("--resume")+1],id);
assert.equal(args[args.indexOf("--input-format")+1],"stream-json");
let data = "";
for await (const chunk of process.stdin) data += chunk;
const prompt = JSON.parse(data).message.content.at(-1).text;
const review = args.includes("dontAsk");
if (review) {
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes("--safe-mode"));
  assert.equal(args[args.indexOf("--system-prompt-snapshot")+1],"off");
  assert.ok(args[args.indexOf("--disallowedTools")+1].includes("Bash"));
  assert.equal(args[args.indexOf("--tools")+1],"Read,Glob,Grep");
}
console.log(JSON.stringify({type:"system",subtype:"init",session_id:id}));
console.log(JSON.stringify({type:"result",subtype:"success",session_id:id,
  total_cost_usd:review?0.03:resume?0.02:0.01, result:review?"review":(resume?"resume:":"start:")+prompt,
  usage:{input_tokens:2,cache_read_input_tokens:8,cache_creation_input_tokens:1,output_tokens:4}}));
`,{mode:0o755});
  const client = new Client({name:"test",version:"1"});
  t.after(async () => {await client.close(); fs.rmSync(dir,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve("dist/index.js"),"mcp"],
    env:{COMMANDCLAUDE_HOME:dir,COMMANDCLAUDE_WAIT_DIR:path.join(dir,"wait"),COMMANDCLAUDE_CLAUDE_BIN:bin,
      COMMANDCLAUDE_EXECUTOR_CHARTER:"off"}}));
  for (const [name,expected] of [["worker_send","start:test"],["worker_send","resume:test"],["worker_review","review"]]) {
    const response = await client.callTool({name,arguments:{cwd:dir,conversation_id:"pair",detail:"full",
      ...(name==="worker_send"?{message:"test"}:{structured:false})}});
    const body = JSON.parse((response.content as {text:string}[])[0].text);
    assert.equal(body.status,"completed",JSON.stringify(body));
    assert.equal(body.last_message,expected);
    assert.equal(body.worker,"claude");
    assert.equal(body.turn_usage.input_tokens,11);
    assert.equal(body.turn_usage.cached_input_tokens,8);
    assert.equal(body.turn_usage.cache_creation_input_tokens,1);
    assert.equal(body.turn_usage.uncached_input_tokens,2);
    assert.equal(body.turn_usage.cache_read_input_tokens,8);
  }
  const result = await client.callTool({name:"worker_session",arguments:{action:"history",conversation_id:"pair"}});
  const history = JSON.parse((result.content as {text:string}[])[0].text);
  assert.equal(history.usage_totals.total_cost_usd,0.03);
  assert.equal(history.usage_totals.total_input_tokens,33);
});

test("native tools are distinct from MCP calls and do not expose input payloads", () => {
  const parser = new JsonlStreamParser();
  const events: ReturnType<typeof parser.parseLine>[] = [];
  const feed = claudeEvents(line => events.push(parser.parseLine(line)));
  feed(JSON.stringify({type:"assistant",message:{content:[
    {type:"tool_use",id:"a",name:"Read",input:{file_path:"sensitive"}},
    {type:"tool_use",id:"b",name:"mcp__docs__query",input:{query:"sensitive"}}
  ]}}));
  feed(JSON.stringify({type:"user",message:{content:[
    {type:"tool_result",tool_use_id:"a",content:"sensitive"},
    {type:"tool_result",tool_use_id:"b",content:"sensitive"}
  ]}}));
  assert.deepEqual(events.map(e => e.kind),["tool_call","mcp_tool_call","tool_call","mcp_tool_call"]);
  assert.ok(!JSON.stringify(parser.getSnapshot()).includes("sensitive"));
});
