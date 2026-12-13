// The pages a person sees when an MCP server sign-in returns, laid out like the dashboard's
// status pages. The colors copy apps/dashboard/app/globals.css by hand: change them together.

// frame-ancestors: a framing site could otherwise press Connect for the person.
const HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "content-type": "text/html; charset=utf-8",
  "referrer-policy": "no-referrer",
};
const STYLE = `
:root{color-scheme:light dark;--bg:oklch(1 0 0);--fg:oklch(0.145 0 0);--muted:oklch(0.556 0 0);
--border:oklch(0.922 0 0);--primary:oklch(0.205 0 0);--primary-fg:oklch(0.985 0 0);
--warning:oklch(0.666 0.179 58.318);--destructive:oklch(0.577 0.245 27.325)}
@media (prefers-color-scheme:dark){:root{--bg:oklch(0.145 0 0);--fg:oklch(0.985 0 0);
--muted:oklch(0.708 0 0);--border:oklch(1 0 0 / 10%);--primary:oklch(0.922 0 0);
--primary-fg:oklch(0.205 0 0);--warning:oklch(0.828 0.189 84.429);--destructive:oklch(0.704 0.191 22.216)}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;
padding:16px;background:var(--bg);color:var(--fg);font:12px/1.5 system-ui,-apple-system,sans-serif;text-align:center}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.label{color:var(--muted)}.label.error{color:var(--destructive)}
h1{margin:0;font-size:14px;font-weight:600}
p{margin:0}.text{max-width:240px;color:var(--muted)}
form{display:flex;flex-direction:column;align-items:center;gap:12px;width:288px;max-width:100%;padding-top:8px}
.warning{color:var(--warning)}
.big{font-size:20px;overflow-wrap:anywhere}.hint{color:var(--muted)}
dl{display:grid;grid-template-columns:auto 1fr;gap:4px 16px;width:100%;margin:0;padding:8px 0;
border-top:1px solid var(--border);border-bottom:1px solid var(--border);text-align:left}
dt{color:var(--muted)}dd{margin:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.buttons{display:flex;gap:8px}
button{height:32px;padding:0 12px;border-radius:8px;font:inherit;font-weight:500;cursor:pointer;
border:1px solid var(--border);background:transparent;color:var(--fg)}
button.primary{background:var(--primary);border-color:var(--primary);color:var(--primary-fg)}
`;

/** The confirm step: Connect sends the same callback back with `answer=connect`. */
export function signInCheckPage(check: {
  account: string | undefined;
  code: string;
  confirm: string;
  provider: string;
  server: string;
  state: string;
}): Response {
  const account = check.account
    ? `<dt>Broods account</dt><dd>${Bun.escapeHTML(check.account)}</dd>`
    : "";

  return html(
    200,
    `<p class="label mono">mcp server</p>
<h1>One last check</h1>
<form method="get">
<input type="hidden" name="state" value="${Bun.escapeHTML(check.state)}">
<input type="hidden" name="code" value="${Bun.escapeHTML(check.code)}">
<input type="hidden" name="confirm" value="${Bun.escapeHTML(check.confirm)}">
<p class="warning">Connect only if you started this connection yourself or asked a Broods agent to. The agent will act as the account you just signed in with.</p>
<div><p class="big mono">${Bun.escapeHTML(check.provider)}</p><p class="hint">Sign-in provider</p></div>
<dl>${account}<dt>MCP server</dt><dd>${Bun.escapeHTML(check.server)}</dd></dl>
<div class="buttons"><button class="primary" name="answer" value="connect">Connect</button><button name="answer" value="cancel">Cancel</button></div>
</form>`,
  );
}

/** A final page: connected, cancelled, or why the sign-in stopped. */
export function signInStatusPage(
  status: number,
  title: string,
  text: string,
): Response {
  const error = status >= 400;

  return html(
    status,
    `<p class="label mono${error ? " error" : ""}">${error ? "error" : "mcp server"}</p>
<h1>${Bun.escapeHTML(title)}</h1>
<p class="text">${Bun.escapeHTML(text)}</p>`,
  );
}

function html(status: number, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Broods</title><style>${STYLE}</style></head><body>${body}</body></html>`,
    { status: status, headers: HEADERS },
  );
}
