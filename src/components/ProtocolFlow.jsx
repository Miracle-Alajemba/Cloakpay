import React, { useRef } from 'react';
import gsap from 'gsap';
import { useGSAP } from '@gsap/react';
import {
  FileTerminal,
  Radio,
  Cpu,
  Lock,
  Key,
  CheckCircle2,
  Shield
} from 'lucide-react';

export default function ProtocolFlow() {
  const flowContainerRef = useRef(null);

  useGSAP(() => {
    const mm = gsap.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      gsap.fromTo(
        flowContainerRef.current?.querySelectorAll('.flow-card') || [],
        { opacity: 0, y: 20 },
        {
          opacity: 1,
          y: 0,
          duration: 0.6,
          stagger: 0.12,
          ease: 'power3.out',
          scrollTrigger: {
            trigger: flowContainerRef.current,
            start: 'top 82%',
            once: true
          }
        }
      );
    });
  }, { scope: flowContainerRef });

  const steps = [
    {
      step: '01',
      title: 'HTTP 402 Challenge Issued',
      badge: 'Client & @cloakpay/express',
      description: 'A client calls a protected endpoint without a session header. The middleware returns HTTP 402 Payment Required with CloakPay’s application-level WWW-Authenticate: Zcash-ZIP321 challenge scheme and a ZIP-321 payment URI.',
      details: [
        'Returns HTTP 402 with CloakPay’s payment challenge; RFC 9110 reserves the status code for future use.',
        'Includes ZIP-321 URI with Base64url-encoded memo parameter (RFC 4648 §5)',
        'Binds challenge to network, amountZatoshis, route, method, and request hash',
      ],
      icon: FileTerminal,
    },
    {
      step: '02',
      title: 'Shielded Zcash Payment Broadcast',
      badge: 'Orchard Shielded Pool',
      description: 'In the intended flow, the user or client wallet broadcasts a shielded Zcash transaction embedding the session token into the 512-byte encrypted memo field.',
      details: [
        'Sender, recipient, and amount are shielded on-chain',
        'Memo encrypted with ChaCha20-Poly1305 to recipient note key',
        'Compatible with standard wallets (Zashi, YWallet, Zingo!)',
      ],
      icon: Radio,
    },
    {
      step: '03',
      title: 'Watch-Only UFVK Detection & Unlock (Intended Flow)',
      badge: 'Rust Sidecar + Turso Store',
      description: 'In the intended flow, the Rust/Zingo watch-only sidecar scans incoming Orchard notes using a Unified Full Viewing Key (UFVK), and TursoSessionStore atomically locks the txid and grants access once confirmed. Funded Mainnet payment-to-unlock has not yet been verified end-to-end.',
      details: [
        'UFVK sidecar holds zero spending keys or spending authority',
        'Enforces confirmation thresholds (1 on Testnet, 6 on Mainnet)',
        'No user account or credit card required',
      ],
      icon: Cpu,
    },
  ];

  return (
    <section id="protocol" ref={flowContainerRef} className="py-20 relative bg-[#fafaf9] border-y border-slate-200">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">

        {/* Section Title */}
        <div className="max-w-3xl mb-12">
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-mono mb-3">
            <Lock className="w-3.5 h-3.5 text-emerald-700" />
            <span>02 / TECHNICAL ARCHITECTURE</span>
          </div>
          <h2 className="text-3xl sm:text-4xl font-semibold text-slate-900 tracking-[-0.025em] font-display">
            How CloakPay works under the hood
          </h2>
          <p className="mt-3 text-slate-600 text-sm sm:text-base leading-relaxed font-sans">
            RFC 9110 reserves HTTP 402 (&lsquo;Payment Required&rsquo;, §15.5.3) for future use; it does not define a payment protocol. CloakPay uses 402 as its application-level payment challenge (via <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200 text-slate-800">WWW-Authenticate: Zcash-ZIP321</code>) and supplies payment instructions using a ZIP-321 URI.
          </p>
        </div>

        {/* 3 Step Protocol Flow Cards: Architectural workbench grid */}
        <div className="rounded-xl border border-slate-200 bg-white shadow-xs divide-y md:divide-y-0 md:divide-x divide-slate-200 grid grid-cols-1 md:grid-cols-3 overflow-hidden">

          {steps.map((s) => {
            const Icon = s.icon;
            return (
              <div
                key={s.step}
                className="flow-card p-6 sm:p-7 flex flex-col justify-between hover:bg-slate-50/50 transition-colors"
              >
                <div>
                  <div className="flex items-center justify-between mb-5">
                    <span className="text-2xl font-semibold font-mono text-emerald-600 tabular-nums">
                      {s.step}
                    </span>
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                      {s.badge}
                    </span>
                  </div>

                  <div className="w-8 h-8 rounded-md bg-emerald-50 border border-emerald-200 flex items-center justify-center mb-4 text-emerald-700">
                    <Icon className="w-4 h-4" />
                  </div>

                  <h3 className="text-base font-semibold text-slate-900 mb-2 font-display">
                    {s.title}
                  </h3>

                  <p className="text-xs sm:text-sm text-slate-600 leading-relaxed mb-5 font-sans">
                    {s.description}
                  </p>
                </div>

                {/* Details list */}
                <div className="pt-4 border-t border-slate-100 space-y-2">
                  {s.details.map((detail, dIdx) => (
                    <div key={dIdx} className="flex items-start gap-2 text-xs text-slate-600 font-sans">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                      <span>{detail}</span>
                    </div>
                  ))}
                </div>

              </div>
            );
          })}

        </div>

        {/* Viewing Key Security & Architecture Clarification */}
        <div className="mt-10 p-6 sm:p-7 rounded-xl bg-white border border-slate-200 shadow-xs flex flex-col lg:flex-row items-center justify-between gap-6">
          <div className="space-y-2 max-w-2xl text-center lg:text-left">
            <div className="inline-flex items-center gap-1.5 text-xs font-mono text-emerald-800">
              <Shield className="w-3.5 h-3.5 text-emerald-600" />
              <span>LEAST-PRIVILEGE SECURITY DESIGN</span>
            </div>
            <h3 className="text-lg font-semibold text-slate-900 font-display">
              Why the watch-only UFVK sidecar protects API providers
            </h3>
            <p className="text-xs sm:text-sm text-slate-600 leading-relaxed font-sans">
              The Rust/Zingo watch-only sidecar is designed to use a <strong>Unified Full Viewing Key (UFVK)</strong> to detect incoming Orchard transfers and decrypt session memos,
              while holding zero spending keys or spending authority (spending keys remain isolated offline). An earlier standalone sidecar Mainnet sync test passed, while the Dec 3, 2026 integrated backend check reported <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded border border-slate-200 text-slate-800">scanner ready=false</code> and <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded border border-slate-200 text-slate-800">currentHeight=0</code>.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-center gap-3 shrink-0">
            <a
              href="https://zips.z.cash/zip-0321"
              target="_blank"
              rel="noreferrer"
              className="px-4 py-2.5 rounded-md bg-slate-100 hover:bg-slate-200 border border-slate-200 text-xs font-mono text-slate-700 transition-colors flex items-center gap-2 focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none"
            >
              <Key className="w-3.5 h-3.5 text-emerald-600" />
              <span>Read ZIP-321 Specification</span>
            </a>
          </div>
        </div>

      </div>
    </section>
  );
}
