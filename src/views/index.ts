export const DEMO_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Inbound Lead Router — Demo</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #ffffff;
        --surface: #f7f7f8;
        --border: #e2e2e6;
        --text: #111113;
        --muted: #62626c;
        --accent: #111113;
        --accent-fg: #ffffff;
        --ok: #15803d;
        --ok-bg: rgba(21, 128, 61, 0.1);
        --warn: #b45309;
        --warn-bg: rgba(180, 83, 9, 0.1);
        --skip: #52525b;
        --skip-bg: rgba(82, 82, 91, 0.1);
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0c0c0e;
          --surface: #151518;
          --border: #27272c;
          --text: #f4f4f6;
          --muted: #9898a3;
          --accent: #f4f4f6;
          --accent-fg: #0c0c0e;
          --ok: #4ade80;
          --ok-bg: rgba(74, 222, 128, 0.12);
          --warn: #fbbf24;
          --warn-bg: rgba(251, 191, 36, 0.12);
          --skip: #a1a1aa;
          --skip-bg: rgba(161, 161, 170, 0.12);
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        background: var(--bg);
        color: var(--text);
        line-height: 1.45;
      }
      .wrap {
        max-width: 980px;
        margin: 0 auto;
        padding: 2rem 1.25rem 3rem;
      }
      header {
        display: flex;
        flex-wrap: wrap;
        justify-content: space-between;
        align-items: baseline;
        gap: 0.5rem;
        margin-bottom: 1.5rem;
      }
      header h1 { font-size: 1.25rem; margin: 0; }
      header p { margin: 0; font-size: 0.875rem; color: var(--muted); }
      .grid {
        display: grid;
        grid-template-columns: 1fr 1.1fr;
        gap: 1.25rem;
        align-items: start;
      }
      @media (max-width: 780px) {
        .grid { grid-template-columns: 1fr; }
      }
      .card {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 10px;
        padding: 1.1rem;
      }
      h2 {
        font-size: 0.75rem;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: var(--muted);
        margin: 0 0 0.75rem;
      }
      .group-label {
        font-size: 0.72rem;
        color: var(--muted);
        margin: 0.75rem 0 0.35rem;
      }
      .group-label:first-of-type { margin-top: 0; }
      .presets {
        display: flex;
        flex-wrap: wrap;
        gap: 0.4rem;
      }
      .preset {
        border: 1px solid var(--border);
        background: var(--bg);
        color: var(--text);
        border-radius: 6px;
        padding: 0.35rem 0.6rem;
        font: inherit;
        font-size: 0.8rem;
        cursor: pointer;
        transition: border-color 120ms, background 120ms;
      }
      .preset:hover { border-color: var(--muted); }
      .preset.active {
        background: var(--accent);
        color: var(--accent-fg);
        border-color: var(--accent);
      }
      form {
        margin-top: 1rem;
        padding-top: 1rem;
        border-top: 1px solid var(--border);
      }
      .row { display: grid; grid-template-columns: 1fr 1fr; gap: 0.65rem; }
      label { display: block; font-size: 0.78rem; font-weight: 600; margin-top: 0.65rem; }
      input, select {
        width: 100%;
        margin-top: 0.25rem;
        padding: 0.5rem 0.65rem;
        border: 1px solid var(--border);
        border-radius: 6px;
        background: var(--bg);
        color: var(--text);
        font: inherit;
        font-size: 0.875rem;
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 0.5rem;
        margin-top: 1rem;
      }
      button.primary, button.secondary {
        padding: 0.55rem 0.9rem;
        border-radius: 6px;
        font: inherit;
        font-size: 0.85rem;
        font-weight: 600;
        cursor: pointer;
      }
      button.primary {
        border: 1px solid var(--accent);
        background: var(--accent);
        color: var(--accent-fg);
      }
      button.secondary {
        border: 1px solid var(--border);
        background: var(--bg);
        color: var(--text);
      }
      .outcome-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        padding: 0.75rem 0.85rem;
        border-radius: 8px;
        margin-bottom: 0.9rem;
        font-size: 0.85rem;
        font-weight: 600;
      }
      .outcome-banner.ok { background: var(--ok-bg); color: var(--ok); }
      .outcome-banner.warn { background: var(--warn-bg); color: var(--warn); }
      .outcome-banner.skip { background: var(--skip-bg); color: var(--skip); }
      .kv {
        display: grid;
        grid-template-columns: 120px 1fr;
        gap: 0.4rem 0.75rem;
        font-size: 0.83rem;
        margin: 0;
      }
      .kv dt { color: var(--muted); }
      .kv dd { margin: 0; word-break: break-all; }
      code, pre {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
        font-size: 0.78rem;
      }
      .dest {
        margin-top: 0.9rem;
        padding: 0.65rem 0.75rem;
        background: var(--bg);
        border: 1px solid var(--border);
        border-radius: 6px;
        font-size: 0.78rem;
        word-break: break-all;
      }
      .dest-label { color: var(--muted); display: block; margin-bottom: 0.25rem; }
      details { margin-top: 0.9rem; }
      summary { cursor: pointer; font-size: 0.8rem; color: var(--muted); }
      pre {
        margin: 0.5rem 0 0;
        padding: 0.75rem;
        background: var(--bg);
        border: 1px solid var(--border);
        border-radius: 6px;
        overflow-x: auto;
      }
    </style>
  </head>
  <body>
    <div class="wrap">
      <header>
        <h1>Inbound Lead Router — Live Demo</h1>
        <p>Click any preset or edit the form to inspect <code>GET /r?is_test=1</code> in real time.</p>
      </header>

      <div class="grid">
        <section class="card">
          <h2>All Routing Outcomes</h2>

          <div class="group-label">Instant Cal.com Booking (303 → Cal.com)</div>
          <div class="presets" id="presets-booking"></div>

          <div class="group-label">Fallback Page (303 → /thanks.html)</div>
          <div class="presets" id="presets-fallback"></div>

          <div class="group-label">Special Rules</div>
          <div class="presets" id="presets-special"></div>

          <form id="lead-form" method="POST" action="/submit">
            <div class="row">
              <div>
                <label for="first_name">First name</label>
                <input id="first_name" name="first_name" value="Ada" />
              </div>
              <div>
                <label for="last_name">Last name</label>
                <input id="last_name" name="last_name" value="Lovelace" />
              </div>
            </div>

            <label for="email">Work email</label>
            <input id="email" name="email" type="email" required value="ada@stripe.com" />

            <label for="help">How can we help?</label>
            <select id="help" name="help">
              <option value="Book a demo">Book a demo / Enterprise pricing</option>
              <option value="Security & procurement">Security &amp; procurement</option>
              <option value="I need help using the product">I need help using the product</option>
            </select>

            <div class="actions">
              <button class="primary" type="button" id="run-preview">Evaluate (Dry-run)</button>
              <button class="secondary" type="submit">Follow Real 303 Redirect →</button>
            </div>
          </form>
        </section>

        <section class="card">
          <h2>Decision Output</h2>
          <div id="banner" class="outcome-banner ok">Loading…</div>

          <dl class="kv" id="details"></dl>

          <div class="dest">
            <span class="dest-label">303 Redirect Location</span>
            <code id="redirect-url"></code>
          </div>

          <details>
            <summary>Raw JSON from <code>/r?is_test=1</code></summary>
            <pre id="raw-json"></pre>
          </details>
        </section>
      </div>
    </div>

    <script>
      const PRESETS = [
        // Instant Booking
        { group: "booking", label: "US Enterprise", first_name: "Ada", last_name: "Lovelace", email: "ada@stripe.com", help: "Book a demo" },
        { group: "booking", label: "US Mid-market", first_name: "Grace", last_name: "Hopper", email: "grace@midmarket.io", help: "Book a demo" },
        { group: "booking", label: "US SMB (Funded)", first_name: "Sam", last_name: "Founder", email: "sam@seedco.ai", help: "Book a demo" },
        { group: "booking", label: "EMEA Enterprise", first_name: "Alan", last_name: "Turing", email: "alan@monzo.com", help: "Book a demo" },
        { group: "booking", label: "EMEA SMB (Funded)", first_name: "Lena", last_name: "Weber", email: "lena@euroai.de", help: "Book a demo" },
        { group: "booking", label: "APAC", first_name: "Melanie", last_name: "Perkins", email: "melanie@canva.com", help: "Book a demo" },
        { group: "booking", label: "CRM Owner Sticky", first_name: "Pat", last_name: "Buyer", email: "pat@acme-customer.com", help: "Book a demo" },

        // Fallback
        { group: "fallback", label: "Below Threshold (Tier 2)", first_name: "Maya", last_name: "Ops", email: "maya@growingco.io", help: "Book a demo" },
        { group: "fallback", label: "Small Biz (Tier 3)", first_name: "Ben", last_name: "Owner", email: "ben@smallshop.io", help: "Book a demo" },
        { group: "fallback", label: "Free-mail (gmail)", first_name: "Alex", last_name: "Personal", email: "alex@gmail.com", help: "Book a demo" },
        { group: "fallback", label: "Academic (.edu)", first_name: "Prof", last_name: "Smith", email: "smith@stanford.edu", help: "Book a demo" },
        { group: "fallback", label: "Enrichment Miss (Unresolved)", first_name: "Chris", last_name: "Stealth", email: "chris@stealth-corp.io", help: "Book a demo" },

        // Special
        { group: "special", label: "Support Inquiry", first_name: "Ada", last_name: "Lovelace", email: "ada@stripe.com", help: "I need help using the product" },
        { group: "special", label: "Non-US .org Excluded", first_name: "Nora", last_name: "NGO", email: "nora@globalcharity.org", help: "Book a demo" },
        { group: "special", label: "Internal QA Always-Book", first_name: "Dom", last_name: "QA", email: "dom@acme.example", help: "Book a demo" },
      ];

      const testToken = new URLSearchParams(window.location.search).get("test_token");
      const form = document.getElementById("lead-form");
      const containers = {
        booking: document.getElementById("presets-booking"),
        fallback: document.getElementById("presets-fallback"),
        special: document.getElementById("presets-special"),
      };
      const buttons = [];

      function esc(value) {
        return String(value ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function setActiveButton(btn) {
        buttons.forEach((b) => b.classList.toggle("active", b === btn));
      }

      PRESETS.forEach((preset, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "preset";
        btn.textContent = preset.label;
        btn.addEventListener("click", () => {
          form.first_name.value = preset.first_name;
          form.last_name.value = preset.last_name;
          form.email.value = preset.email;
          form.help.value = preset.help;
          setActiveButton(btn);
          evaluate();
        });
        containers[preset.group].appendChild(btn);
        buttons.push(btn);
        if (idx === 0) btn.classList.add("active");
      });

      function formatFunding(val) {
        if (!val) return "—";
        if (val >= 1e9) return "$" + (val / 1e9).toFixed(1) + "B";
        if (val >= 1e6) return "$" + Math.round(val / 1e6) + "M";
        return "$" + val.toLocaleString();
      }

      async function evaluate() {
        const params = new URLSearchParams({
          first_name: form.first_name.value,
          last_name: form.last_name.value,
          email: form.email.value,
          help: form.help.value,
          is_test: "1",
        });

        const headers = testToken ? { "x-router-test-token": testToken } : {};
        const res = await fetch("/r?" + params.toString(), { headers });
        const data = await res.json();
        const d = data.decision;
        const e = data.enrichment;

        const banner = document.getElementById("banner");
        if (!res.ok) {
          banner.className = "outcome-banner warn";
          banner.innerHTML = \`<span>Request blocked (\${esc(data.error || res.status)})</span><span>\${esc(res.status)}</span>\`;
          document.getElementById("details").innerHTML = "";
          document.getElementById("redirect-url").textContent = "";
          document.getElementById("raw-json").textContent = JSON.stringify(data, null, 2);
          return;
        }

        if (!d) {
          banner.className = "outcome-banner skip";
          banner.innerHTML = "<span>Invalid email → Fallback</span><span>303</span>";
          document.getElementById("details").innerHTML = "";
          document.getElementById("redirect-url").textContent = data.wouldRedirectTo || "";
          document.getElementById("raw-json").textContent = JSON.stringify(data, null, 2);
          return;
        }

        if (d.showBooking) {
          banner.className = "outcome-banner ok";
          const routeLabel = d.accountOwnerEmail
            ? "Owner Sticky → " + d.accountOwnerEmail
            : "Instant Booking → " + d.segment;
          banner.innerHTML = \`<span>✓ \${esc(routeLabel)}</span><span>\${esc(d.tierLabel)}</span>\`;
        } else if (!d.sendToCrm) {
          banner.className = "outcome-banner skip";
          banner.innerHTML = "<span>⊘ Excluded from Sales CRM (Support)</span><span>Fallback</span>";
        } else {
          banner.className = "outcome-banner warn";
          banner.innerHTML = \`<span>→ Fallback Page (Async Follow-up)</span><span>\${esc(d.tierLabel)}</span>\`;
        }

        const rows = [
          ["Qualified", esc(\`\${d.qualified ? "Yes" : "No"} (\${d.qualificationReason})\`)],
          ["Enrichment", esc(d.enrichmentRan
            ? (e.name ? \`\${e.name} · \${e.employees ?? "?"} emp · \${formatFunding(e.funding)} · \${e.country ?? "?"}\` : "Ran — no match (unresolved)")
            : "Skipped (free-mail / academic)")],
          ["CRM Owner", esc(d.accountOwnerEmail || "None (territory round-robin)")],
          ["Send to CRM", esc(d.sendToCrm ? "Yes (async via Trigger.dev)" : "No (filtered out)")],
          ["Lead UUID", \`<code>\${esc(d.leadUuid)}</code>\`],
          ["Latency", esc(\`\${data.meta.durationMs} ms · mode=\${data.meta.mode}\`)],
        ];

        document.getElementById("details").innerHTML = rows
          .map(([k, v]) => \`<dt>\${esc(k)}</dt><dd>\${v}</dd>\`)
          .join("");

        document.getElementById("redirect-url").textContent = data.wouldRedirectTo;
        document.getElementById("raw-json").textContent = JSON.stringify(data, null, 2);
      }

      document.getElementById("run-preview").addEventListener("click", evaluate);
      form.addEventListener("input", () => setActiveButton(null));
      form.addEventListener("change", evaluate);
      evaluate();
    </script>
  </body>
</html>
`;
