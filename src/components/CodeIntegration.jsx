import React, { useState, useRef } from 'react';
import gsap from 'gsap';
import { useGSAP } from '@gsap/react';
import { Copy, Check, Code2, Shield } from 'lucide-react';

const CODE_EXAMPLES = {
  express: {
    language: 'javascript',
    filename: 'server.mjs',
    code: `import express from 'express';
import {
  cloakPayGate,
  SidecarScannerClient,
  TursoSessionStore,
} from '@cloakpay/express';

const app = express();
app.use(express.json());

// HTTP client for the separate watch-only Rust sidecar (services/zcash-sidecar).
// The Rust sidecar must be built and running separately; reads ZCASH_SCANNER_TOKEN from env.
const scanner = new SidecarScannerClient({
  scannerUrl: process.env.ZCASH_SCANNER_URL,
  merchantAddress: process.env.ZCASH_MERCHANT_ADDRESS,
});

const gate = cloakPayGate({
  amountZatoshis: 100000, // 0.001 ZEC (Mainnet) or 0.001 TAZ (Testnet)
  merchantAddress: process.env.ZCASH_MERCHANT_ADDRESS,
  store: process.env.TURSO_DATABASE_URL ? new TursoSessionStore() : undefined,
  verifier: scanner.asVerifier(),
});

app.post('/api/v1/inference', gate, (req, res) => {
  res.json({
    status: 'ok',
    txid: req.cloakPay.txid,
    amountZEC: req.cloakPay.amountZEC,
    network: req.cloakPay.network,
  });
});

app.listen(3000);`
  },
  sidecar: {
    language: 'javascript',
    filename: 'custom-verifier.mjs',
    code: `import express from 'express';
import { cloakPayGate, TursoSessionStore } from '@cloakpay/express';

const app = express();
app.use(express.json());

// Without a running Rust sidecar (services/zcash-sidecar), supply your own
// async verifier callback; otherwise verification fails closed (HTTP 503).
app.post(
  '/api/v1/inference',
  cloakPayGate({
    network: 'mainnet',
    amountZatoshis: 100000,
    merchantAddress: process.env.ZCASH_MERCHANT_ADDRESS,
    store: new TursoSessionStore(),
    verifier: async ({ expectedMemo, expectedZatoshis, network, merchantAddress, minConfirmations }) => {
      // Implement your own Orchard note lookup here and return:
      // { status: 'confirmed', txid, confirmations, amountZatoshis: expectedZatoshis } or null
      return null;
    },
  }),
  (req, res) => {
    res.json({
      txid: req.cloakPay.txid,
      sessionId: req.cloakPay.sessionId,
      amountZEC: req.cloakPay.amountZEC,
    });
  }
);`
  },
  env: {
    language: 'bash',
    filename: '.env.mainnet + sidecar',
    code: `# 1. Build & run the watch-only Rust/Zingo UFVK sidecar from the CloakPay repo:
#    cargo run --release --manifest-path services/zcash-sidecar/Cargo.toml
#
# 2. Configure @cloakpay/express & Turso Cloud (required on Mainnet):
ZCASH_NETWORK=mainnet
ZCASH_MERCHANT_ADDRESS=u1your_mainnet_unified_address_here
ZCASH_MIN_CONFIRMATIONS=6
ZCASH_SCANNER_URL=http://127.0.0.1:8099
ZCASH_SCANNER_TOKEN=your_sidecar_bearer_token_here

TURSO_DATABASE_URL=libsql://your-database-name.turso.io
TURSO_AUTH_TOKEN=your_turso_auth_token_here`
  }
};

function renderHighlightedCode(code) {
  return code.split('\n').map((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('#')) {
      return (
        <div key={idx} className="text-slate-400 italic">
          {line}
        </div>
      );
    }
    const parts = line.split(/('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|process\.env\.[A-Z_]+|\b(?:import|export|from|const|async|await|return|new)\b|\b(?:cloakPayGate|SidecarScannerClient|TursoSessionStore)\b)/g);
    return (
      <div key={idx} className="leading-relaxed">
        {parts.map((part, pIdx) => {
          if (!part) return null;
          if (/^(?:cloakPayGate|SidecarScannerClient|TursoSessionStore)$/.test(part)) {
            return <span key={pIdx} className="text-emerald-700 font-bold">{part}</span>;
          }
          if (/^['"]/.test(part)) {
            return <span key={pIdx} className="text-emerald-700">{part}</span>;
          }
          if (/\b(?:import|export|from|const|async|await|return|new)\b/.test(part)) {
            return <span key={pIdx} className="text-indigo-600 font-semibold">{part}</span>;
          }
          if (/^process\.env/.test(part)) {
            return <span key={pIdx} className="text-amber-800 font-medium">{part}</span>;
          }
          return <span key={pIdx} className="text-slate-800">{part}</span>;
        })}
      </div>
    );
  });
}

export default function CodeIntegration() {
  const [activeTab, setActiveTab] = useState('express');
  const [copied, setCopied] = useState(false);
  const codeSectionRef = useRef(null);

  useGSAP(() => {
    const mm = gsap.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      gsap.fromTo(
        codeSectionRef.current?.querySelector('.code-window'),
        { opacity: 0, y: 25 },
        {
          opacity: 1,
          y: 0,
          duration: 0.7,
          ease: 'power3.out',
          scrollTrigger: {
            trigger: codeSectionRef.current,
            start: 'top 82%',
            once: true
          }
        }
      );
    });
  }, { scope: codeSectionRef });

  const currentCode = CODE_EXAMPLES[activeTab];

  const handleCopy = () => {
    navigator.clipboard.writeText(currentCode.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <section id="developers" ref={codeSectionRef} className="py-20 relative bg-[#fafaf9] border-t border-slate-200">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">
        
        {/* Section Header */}
        <div className="max-w-3xl mb-12">
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-mono mb-3">
            <Code2 className="w-3.5 h-3.5 text-emerald-700" />
            <span>03 / DEVELOPER INTEGRATION</span>
          </div>
          <h2 className="text-3xl sm:text-4xl font-semibold text-slate-900 tracking-tight font-display">
            Add per-request payments to your API in minutes
          </h2>
          <p className="mt-3 text-slate-600 text-sm sm:text-base leading-relaxed font-sans">
            <code className="font-mono text-xs sm:text-sm text-emerald-800 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200">@cloakpay/express</code> (v0.1.0) ships the Express middleware (<code className="font-mono text-xs sm:text-sm text-slate-800">cloakPayGate</code>), durable store (<code className="font-mono text-xs sm:text-sm text-slate-800">TursoSessionStore</code>), and HTTP client (<code className="font-mono text-xs sm:text-sm text-slate-800">SidecarScannerClient</code>). Live Orchard scanning requires building and running the separate watch-only Rust UFVK sidecar (<code className="font-mono text-xs sm:text-sm text-slate-800">services/zcash-sidecar</code>) in the CloakPay repo, or providing a custom <code className="font-mono text-xs sm:text-sm text-slate-800">verifier</code> function.
          </p>
        </div>

        {/* Code Showcase Terminal Window - Light Visual Theme */}
        <div className="code-window max-w-4xl mx-auto rounded-xl bg-white border border-slate-200 shadow-xs overflow-hidden">
          
          {/* Terminal Tabs & Header */}
          <div className="px-5 py-3 bg-slate-50/90 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
            
            {/* Left language tabs */}
            <div role="tablist" aria-label="Code language examples" className="flex items-center gap-1.5 p-1 rounded-lg bg-slate-100 border border-slate-200/80 text-xs">
              <button
                role="tab"
                aria-selected={activeTab === 'express'}
                onClick={() => setActiveTab('express')}
                className={`px-3 py-1.5 rounded-md font-sans text-xs transition-all cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none ${
                  activeTab === 'express'
                    ? 'bg-white text-slate-900 border border-slate-200/80 shadow-xs font-semibold'
                    : 'text-slate-600 hover:text-slate-900 border border-transparent'
                }`}
              >
                @cloakpay/express
              </button>

              <button
                role="tab"
                aria-selected={activeTab === 'sidecar'}
                onClick={() => setActiveTab('sidecar')}
                className={`px-3 py-1.5 rounded-md font-sans text-xs transition-all cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none ${
                  activeTab === 'sidecar'
                    ? 'bg-white text-slate-900 border border-slate-200/80 shadow-xs font-semibold'
                    : 'text-slate-600 hover:text-slate-900 border border-transparent'
                }`}
              >
                Sidecar + Custom Verifier
              </button>

              <button
                role="tab"
                aria-selected={activeTab === 'env'}
                onClick={() => setActiveTab('env')}
                className={`px-3 py-1.5 rounded-md font-sans text-xs transition-all cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none ${
                  activeTab === 'env'
                    ? 'bg-white text-slate-900 border border-slate-200/80 shadow-xs font-semibold'
                    : 'text-slate-600 hover:text-slate-900 border border-transparent'
                }`}
              >
                Mainnet &amp; Turso Env
              </button>
            </div>

            {/* Right: Filename & Copy button */}
            <div className="flex items-center gap-3">
              <span className="text-xs font-mono text-slate-500 bg-white px-2 py-0.5 rounded border border-slate-200 shadow-2xs">
                {currentCode.filename}
              </span>
              <button
                onClick={handleCopy}
                className="px-2.5 py-1.5 rounded-md bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 hover:text-slate-900 transition-colors cursor-pointer text-xs flex items-center gap-1.5 shadow-2xs focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5 text-slate-500" />}
                <span className="font-sans font-medium">{copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>

          </div>

          {/* Terminal Code Body - Light Neutral Surface with Dark Readable Text */}
          <div className="p-6 overflow-x-auto font-mono text-xs sm:text-[13px] leading-relaxed text-slate-800 bg-[#fafaf9] border-b border-slate-200">
            <pre className="select-all">
              <code>{renderHighlightedCode(currentCode.code)}</code>
            </pre>
          </div>

          {/* Security & implementation status footer */}
          <div className="px-6 py-3 bg-slate-50 flex flex-wrap items-center justify-between gap-4 text-xs font-mono text-slate-600">
            <div className="flex items-center gap-2 bg-white px-2.5 py-1 rounded border border-slate-200 shadow-2xs">
              <span className="text-emerald-700 font-bold">$</span>
              <span className="text-slate-800">npm install @cloakpay/express express</span>
            </div>
            <div className="flex items-center gap-2 text-xs font-sans text-slate-600">
              <Shield className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
              <span>Separate Rust/Zingo sidecar uses a Unified Full Viewing Key (UFVK) — zero spending keys</span>
            </div>
          </div>

        </div>

        {/* Repository Implementation Status Note */}
        <div className="max-w-4xl mx-auto mt-6 p-4 rounded-xl bg-white border border-slate-200 text-xs text-slate-600 font-sans leading-relaxed shadow-2xs space-y-1.5">
          <p>
            <strong className="text-slate-900">Package vs. Sidecar:</strong> Installing <code className="font-mono text-[11px] text-slate-800">@cloakpay/express</code> alone does not run a Zcash scanner. Run <code className="font-mono text-[11px] text-slate-800">services/zcash-sidecar</code> separately for live watch-only scanning or pass a custom <code className="font-mono text-[11px] text-slate-800">verifier</code> callback to <code className="font-mono text-[11px] text-slate-800">cloakPayGate</code>.
          </p>
          <p>
            <strong className="text-slate-900">Verification boundary:</strong> The hosted frontend runs a simulated Testnet UI demo and is not wired to a live Mainnet checkout. Verified components include the simulated Testnet UI demo, HTTP 402 ZIP-321 challenge issuance, <code className="font-mono text-[11px] text-slate-800">TursoSessionStore</code> session/replay persistence, an earlier standalone watch-only Rust sidecar Mainnet sync test (<code className="font-mono text-[11px] text-slate-800">zec.rocks:443</code>), and 148 automated unit/integration/E2E tests. In contrast, the Dec 3, 2026 integrated backend check returned <code className="font-mono text-[11px] text-slate-800">scanner ready=false</code> and <code className="font-mono text-[11px] text-slate-800">currentHeight=0</code>—do not assume the integrated backend is currently ready. Funded Mainnet payment-to-unlock remains unverified end-to-end.
          </p>
        </div>

      </div>
    </section>
  );
}
