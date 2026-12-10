#!/usr/bin/env node
import { checkService, formatReport } from './check/index.ts';

const USAGE = `Usage: hkaimcp check <MCP URL> [--register] [--json] [--strict]

Checks what MCP clients (Claude, ChatGPT, Grok Bot, Codex…) rely on: the 401 and its metadata,
OAuth discovery, PKCE, error answers, no open redirect.

  HKAIMCP_TOKEN=<token or key>  also connect over MCP and check the tools (initialize, tools/list, events/list)
  --register                     also register a client (it stays registered) to check redirect rules and PKCE
  --json                         print the report as JSON
  --strict                       exit 1 when a "should" check fails too

Exit code: 0 when no "must" check failed, 1 otherwise, 2 for a usage error.`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== 'check' || rest.includes('--help') || rest.includes('-h')) {
    console.log(USAGE);
    return command === 'check' || command === '--help' || command === '-h' ? 0 : 2;
  }
  const flags = new Set(rest.filter((a) => a.startsWith('--')));
  const unknown = [...flags].filter((f) => !['--register', '--json', '--strict'].includes(f));
  const urls = rest.filter((a) => !a.startsWith('--'));
  if (unknown.length || urls.length !== 1) {
    console.error(unknown.length ? `Unknown option ${unknown.join(', ')}` : 'Give one MCP URL');
    console.error(USAGE);
    return 2;
  }
  let url: string;
  try {
    url = new URL(urls[0] as string).href;
  } catch {
    console.error(`Not a URL: ${urls[0]}`);
    return 2;
  }
  const report = await checkService(url, { token: process.env.HKAIMCP_TOKEN || undefined, register: flags.has('--register') });
  console.log(flags.has('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
  const shouldFailed = report.results.some((r) => r.level === 'should' && r.status === 'fail');
  return report.ok && !(flags.has('--strict') && shouldFailed) ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
