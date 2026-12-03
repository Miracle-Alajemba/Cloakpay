import React, { useState, useEffect, useRef } from 'react';
import gsap from 'gsap';
import { useGSAP } from '@gsap/react';
import {
  Bot,
  Send,
  ShieldCheck,
  Lock,
  Unlock,
  Terminal,
  Copy,
  Check,
  Code2,
  RotateCcw,
  KeyRound,
  EyeOff,
  Radio,
  FastForward,
  Search,
  AlertCircle
} from 'lucide-react';
import { encodeZip321Memo, buildZip321Uri } from '../utils/zip321';

const PRESET_PROMPTS = [
  {
    id: 'swiss-zk',
    title: 'Swiss ZK Patent Clause',
    category: 'Legal / IP',
    query: 'Draft a zero-knowledge cryptographic circuit patent assignment clause under Swiss private international law with no US nexus.',
    previewText: `CONFIDENTIAL MEMORANDUM & ARBITRATION SPECIFICATION
Jurisdiction: Canton of Zurich / Swiss Chambers' Arbitration Institution (SCAI)
Subject: Assignment of Zero-Knowledge Arithmetic Circuit Intellectual Property & Prover Infrastructure

1. DEFINITION OF SHIELDED IP ASSETS:
The Assignor irrevocably conveys to Assignee all global proprietary interests, copyrightable cryptographic compositions, Constraint Systems (R1CS, Plonkish Arithmetization), and Halo 2 recursive polynomial verifier implementations.

2. EXCLUSION OF EXTRATERRITORIAL DISCLOSURE:
Neither party shall be compelled to deposit proving keys or viewing keys into any foreign escrow or regulatory clearinghouse, in accordance with Article 271 of the Swiss Criminal Code...`,
    lockedText: `3. MEMO-BASED ATTESTATION & ROYALTIES:
Royalty distributions shall execute unconditionally via HTTP 402 endpoints utilizing Zcash Unified Addresses (ZIP-316). Every transfer shall commit a cryptographic proof hash to the 512-byte shielded memo field, establishing non-repudiation without identifying the transacting legal entities.

4. DISPUTE RESOLUTION & CHOICE OF VENUE:
Any controversy, claim, or breach arising from this Circuit Assignment shall be settled exclusively by arbitration administered by the Swiss Arbitration Centre under the Swiss Rules of International Arbitration, seated in Zurich, Switzerland. The proceedings shall be conducted in English, with evidentiary zero-knowledge proofs submitted as self-authenticating cryptographic exhibits.

5. NON-DISCLOSURE OF VIEWING KEYS:
Watch-only Unified Full Viewing Keys (UFVKs) remain solely within the isolated verification environment. No third-party auditor may subpoena secret viewing keys without formal letters rogatory conforming to the Hague Evidence Convention.`
  },
  {
    id: 'smart-contract-audit',
    title: 'AI Payment Agent Audit',
    category: 'Cybersecurity',
    query: 'Adversarial audit of an autonomous AI payment agent for transaction memo replay and timing correlation attacks.',
    previewText: `OFFENSIVE SECURITY REPORT: SEC-ZEC-402-AI
Target: Autonomous HTTP 402 Micropayment Daemon v2.4
Vector: Side-Channel Timing & Memo Replay Vulnerability Analysis

EXECUTIVE SUMMARY:
We performed black-box adversarial modeling against the daemon's ephemeral session matching engine. The engine binds HTTP 402 challenge tokens with 512-byte encrypted Orchard memo notes.

FINDING 1 [INFORMATIONAL - MITIGATED]:
Timing analysis on mempool decrypt operations confirmed constant-time decryption loops using libpasta and sapling-crypto primitives. No cryptographic leakage observed during trial decryption...`,
    lockedText: `FINDING 2 [CRITICAL HARDENING REQUIREMENT]:
Mempool Replay Attack Surface: If an attacker intercepts the plaintext session token via unencrypted HTTP/1.1 transport, they could broadcast a malformed transaction citing the victim's session hash.
REMEDIATION: Enforce end-to-end TLS 1.3 with Certificate Transparency and embed an ephemeral Ed25519 client public key in the HTTP Authorization challenge header.

FINDING 3 [PRIVACY CORRELATION RISK]:
Transaction output amounts must adhere strictly to quantized buckets (e.g., exactly 0.001 ZEC or 0.01 ZEC) to thwart blockchain clustering heuristics that monitor anomalous fractionals.`
  },
  {
    id: 'decentralized-media',
    title: 'Micro-Royalty Stream',
    category: 'Decentralized API',
    query: 'Structured cross-border micro-royalty agreement for decentralized media streaming with shielded micropayments.',
    previewText: `STREAMING ARCHITECTURE SPECIFICATION: RFC-MEDIA-SHIELD
Protocol: HTTP 402 Pay-Per-Chunk (Byte-Range 206 Protected Gateways)
Asset: Master Audio Archive [Lossless 24-bit 96kHz FLAC]

OVERVIEW:
Media chunks are partitioned into 1.5MB segmented payloads. The client player requests /media/chunk_0042.bin. The reverse-proxy returns status code 402 with WWW-Authenticate: Zcash-ZIP321 headers.

AUTHENTICATION PIPELINE:
Client wallet signs an Orchard shielded output of 0.001 ZEC with memo 'CHUNK:42:EXP_1731234900'. Media gateway verifies the note in mempool and issues an HTTP 206 Partial Content response...`,
    lockedText: `STREAM BUFFERING LOGIC:
The client media player maintains a lookahead buffer of 3 prepaid chunks. When network latency drops below 200ms, pipelined ZIP-321 micro-transactions guarantee gapless playback without stalling audio streams.

AUDIT & TAX EXEMPTION RATIONALE:
Because micro-payments settle directly to creator shielded pools, zero intermediary financial processors hold user custody, eliminating credit card chargeback reserves and merchant processing fees.`
  }
];

export default function AiDemoTerminal({ onTriggerPaywall, isUnlocked, unlockedSessionId, backendHealth = {} }) {
  const [selectedPrompt, setSelectedPrompt] = useState(PRESET_PROMPTS[0]);
  const [inputQuery, setInputQuery] = useState(PRESET_PROMPTS[0].query);
  const [isGenerating, setIsGenerating] = useState(false);
  const [hasTriggeredPaywall, setHasTriggeredPaywall] = useState(false);

  // View Modes: 'assistant' | 'memo-inspector' | 'inspector'
  const [viewMode, setViewMode] = useState('assistant');
  const [copiedResponse, setCopiedResponse] = useState(false);
  const [copiedMemo, setCopiedMemo] = useState(false);
  const [copiedZipUri, setCopiedZipUri] = useState(false);

  // Typewriter streaming state for confidential unlocked text
  const [displayedWordsCount, setDisplayedWordsCount] = useState(0);
  const [isStreamingText, setIsStreamingText] = useState(false);

  const terminalRef = useRef(null);
  const paywallCardRef = useRef(null);
  const successBannerRef = useRef(null);
  const streamingContainerRef = useRef(null);

  const lockedWords = selectedPrompt.lockedText.split(' ');

  // GSAP animation with useGSAP and ScrollTrigger
  useGSAP(() => {
    const mm = gsap.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      gsap.fromTo(
        terminalRef.current,
        { opacity: 0, y: 15 },
        {
          opacity: 1,
          y: 0,
          duration: 0.5,
          ease: 'power3.out',
          scrollTrigger: {
            trigger: terminalRef.current,
            start: 'top 85%',
            once: true
          }
        }
      );
    });
  }, { scope: terminalRef });

  // When unlock state transitions to true:
  useEffect(() => {
    if (isUnlocked) {
      if (paywallCardRef.current) {
        gsap.to(paywallCardRef.current, {
          opacity: 0,
          scale: 0.98,
          height: 0,
          paddingTop: 0,
          paddingBottom: 0,
          marginTop: 0,
          marginBottom: 0,
          duration: 0.35,
          ease: 'power2.inOut',
          onComplete: () => {
            setDisplayedWordsCount(0);
            setIsStreamingText(true);
          }
        });
      } else {
        setDisplayedWordsCount(0);
        setIsStreamingText(true);
      }
    }
  }, [isUnlocked]);

  // Word-by-word streaming effect
  useEffect(() => {
    if (!isStreamingText) return;

    if (displayedWordsCount < lockedWords.length) {
      const timer = setTimeout(() => {
        setDisplayedWordsCount((prev) => prev + 1);
      }, 40);
      return () => clearTimeout(timer);
    } else {
      setIsStreamingText(false);
    }
  }, [isStreamingText, displayedWordsCount, lockedWords.length]);

  const handleSelectPreset = (preset) => {
    setSelectedPrompt(preset);
    setInputQuery(preset.query);
    if (isUnlocked) {
      setDisplayedWordsCount(0);
      setIsStreamingText(true);
    }
  };

  const handleRunQuery = (e) => {
    e.preventDefault();
    if (!inputQuery.trim()) return;

    setIsGenerating(true);

    setTimeout(() => {
      setIsGenerating(false);
      if (!isUnlocked) {
        setHasTriggeredPaywall(true);
      } else {
        setDisplayedWordsCount(0);
        setIsStreamingText(true);
      }
    }, 400);
  };

  const handleResetDemo = () => {
    window.location.reload();
  };

  const handleFastForwardStream = () => {
    setDisplayedWordsCount(lockedWords.length);
    setIsStreamingText(false);
  };

  const copyFullResponse = () => {
    const fullText = `${selectedPrompt.previewText}\n\n${selectedPrompt.lockedText}`;
    navigator.clipboard.writeText(fullText);
    setCopiedResponse(true);
    setTimeout(() => setCopiedResponse(false), 2000);
  };

  // ZIP-321 Spec details (aligned with Testnet simulation / @cloakpay/express defaults)
  const effectiveSessionId = unlockedSessionId || 'sess_9e14a8f9c';
  const plaintextMemo = `cp_testnet_${effectiveSessionId.replace(/^sess_/, '')}`;
  const base64urlMemo = encodeZip321Memo(plaintextMemo);
  const sampleRecipientAddress = 'utest193cduapq3ggad4fxvzuqsy35nlx74j25dv0ru2mmfnvdfa95hmxggahrgln5p4092289n7rzvy6wapm5fqpw2ymj4k2eaxktyudr5wt8';
  const fullZip321Uri = buildZip321Uri({
    address: sampleRecipientAddress,
    amount: '0.001',
    memo: plaintextMemo
  });

  // Status mapping: 'Payment requested' -> 'Waiting for payment' -> 'Payment detected' -> 'Access granted'
  const currentDemoStatus = isUnlocked
    ? (isStreamingText ? 'Payment detected' : 'Access granted')
    : 'Payment requested';

  return (
    <section id="workbench" className="py-16 md:py-20 relative bg-[#fafaf9]">
      {/* Anchor alias to ensure #demo links scroll correctly */}
      <div id="demo" className="sr-only" aria-hidden="true" />

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">

        {/* Section Header */}
        <div className="text-center max-w-3xl mx-auto mb-8">
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-white border border-slate-200 text-slate-700 text-xs font-mono mb-3 shadow-2xs">
            <Terminal className="w-3.5 h-3.5 text-emerald-600" />
            <span>Interactive Payment Workbench</span>
          </div>
          <h2 className="text-3xl sm:text-4xl font-semibold text-slate-900 tracking-[-0.025em] font-display">
            Test a paid API request in real time
          </h2>
          <p className="mt-3 text-slate-600 text-sm sm:text-base leading-relaxed font-sans max-w-2xl mx-auto">
            Experience how an API endpoint issues an HTTP 402 challenge with a ZIP-321 payment request, and unlocks the response upon verification.
          </p>
        </div>

        {/* Preset Query Buttons */}
        <div className="mb-6 flex flex-wrap items-center justify-center gap-2">
          <span className="text-xs text-slate-500 font-sans mr-1">
            Sample requests:
          </span>
          {PRESET_PROMPTS.map((preset) => (
            <button
              key={preset.id}
              onClick={() => handleSelectPreset(preset)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-all cursor-pointer flex items-center gap-1.5 focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none ${
                selectedPrompt.id === preset.id
                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-300 shadow-xs'
                  : 'bg-white text-slate-700 hover:text-slate-900 border border-slate-200/80 hover:border-slate-300'
              }`}
            >
              <span className="text-[10px] uppercase font-mono px-1 py-0.2 rounded bg-slate-100 text-slate-500">
                {preset.category}
              </span>
              <span>{preset.title}</span>
            </button>
          ))}
        </div>

        {/* The Main Terminal Interface Container */}
        <div
          ref={terminalRef}
          className="rounded-xl bg-white border border-slate-200/90 shadow-sm overflow-hidden text-left"
        >
          {/* Top Bar of the Terminal */}
          <div className="px-5 py-3.5 bg-slate-50/80 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-3">

            {/* Left title & endpoint */}
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1.5">
                <div className="w-2.5 h-2.5 rounded-full bg-slate-300" />
                <div className="w-2.5 h-2.5 rounded-full bg-slate-300" />
                <div className="w-2.5 h-2.5 rounded-full bg-slate-300" />
              </div>
              <div className="h-4 w-px bg-slate-200 ml-1" />
              <div className="flex items-center gap-2">
                <Bot className="w-4 h-4 text-emerald-600" />
                <span className="font-semibold text-slate-900 text-sm font-sans">
                  API Endpoint
                </span>
                <span className="text-[11px] font-mono text-slate-500 hidden sm:inline">
                  POST /v1/legal/synthesize
                </span>
              </div>
            </div>

            {/* Right mode tabs & Simulation Notice */}
            <div className="flex items-center gap-2 flex-wrap">
              {/* Simulation Notice Badge */}
              <span className="px-2 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-amber-800 text-[11px] font-mono">
                Simulation — no real payment is made
              </span>

              {/* Tab Switcher */}
              <div className="flex rounded-md bg-slate-100 p-0.5 border border-slate-200/80 text-xs overflow-x-auto max-w-full scrollbar-none">
                <button
                  onClick={() => setViewMode('assistant')}
                  className={`px-3 py-1 rounded transition-colors flex items-center gap-1.5 cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none ${
                    viewMode === 'assistant'
                      ? 'bg-white text-slate-900 font-semibold shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Bot className="w-3.5 h-3.5 text-slate-500" />
                  Request & Output
                </button>

                <button
                  onClick={() => setViewMode('memo-inspector')}
                  className={`px-3 py-1 rounded transition-colors flex items-center gap-1.5 cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none ${
                    viewMode === 'memo-inspector'
                      ? 'bg-white text-slate-900 font-semibold shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <KeyRound className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Decoded Memo [Judges]</span>
                </button>

                <button
                  onClick={() => setViewMode('inspector')}
                  className={`px-3 py-1 rounded transition-colors flex items-center gap-1.5 cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none ${
                    viewMode === 'inspector'
                      ? 'bg-white text-slate-900 font-semibold shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Code2 className="w-3.5 h-3.5 text-slate-500" />
                  HTTP 402 Inspector
                </button>
              </div>

              {/* State Badge */}
              <div className="hidden lg:flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono border border-slate-200 bg-white">
                {isUnlocked ? (
                  <span className="flex items-center gap-1.5 text-emerald-700 font-medium">
                    <Unlock className="w-3 h-3 text-emerald-600" />
                    Access granted
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5 text-amber-700 font-medium">
                    <Lock className="w-3 h-3 text-amber-600" />
                    Status: Payment requested
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Success Banner when Unlocked */}
          {isUnlocked && (
            <div
              ref={successBannerRef}
              className="px-6 py-3.5 bg-emerald-50/80 border-b border-emerald-200/80 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-center gap-3">
                <div className="w-7 h-7 rounded-lg bg-emerald-100 border border-emerald-200 flex items-center justify-center text-emerald-700 shrink-0">
                  <ShieldCheck className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs sm:text-sm font-semibold text-emerald-900 font-sans">
                      Payment Verified (Simulation) — Access Granted
                    </span>
                    <span className="text-[10px] bg-emerald-100 text-emerald-800 border border-emerald-200 px-1.5 py-0.2 rounded font-mono">
                      UFVK Demo Verified
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-600 font-sans flex items-center gap-2 mt-0.5">
                    <span>Session: <code className="text-emerald-800 font-mono font-medium">{effectiveSessionId}</code></span>
                    <span>•</span>
                    <span>Simulated watch-only UFVK memo verification</span>
                  </div>
                </div>
              </div>

              <button
                onClick={() => setViewMode('memo-inspector')}
                className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-50 border border-emerald-300 text-emerald-800 text-xs font-mono font-medium flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none"
              >
                <Search className="w-3.5 h-3.5 text-emerald-600" />
                Inspect Decoded 512-Byte Memo
              </button>
            </div>
          )}

          {/* Terminal Body Content */}
          <div className="p-6">

            {/* VIEW MODE 1: ASSISTANT CHAT / API DEMO */}
            {viewMode === 'assistant' && (
              <div className="space-y-6">

                {/* User Prompt Bubble */}
                <div className="flex items-start gap-3 max-w-3xl">
                  <div className="w-8 h-8 rounded-md bg-slate-100 border border-slate-200 flex items-center justify-center shrink-0">
                    <span className="text-xs font-mono font-bold text-slate-600">REQ</span>
                  </div>
                  <div className="p-4 rounded-lg bg-slate-50 border border-slate-200/80 text-slate-800 text-sm leading-relaxed font-sans">
                    {inputQuery}
                  </div>
                </div>

                {/* AI Response Bubble */}
                <div className="flex items-start gap-3">
                  <div className="w-8 h-8 rounded-md bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
                    <Bot className="w-4 h-4 text-emerald-600" />
                  </div>

                  <div className="flex-1 overflow-hidden space-y-4">

                    {/* Unlocked Preview Section (Visible to everyone) */}
                    <div className="p-5 rounded-lg bg-slate-50 border border-slate-200/70 font-mono text-xs sm:text-[13px] text-slate-700 leading-relaxed whitespace-pre-wrap select-text">
                      {selectedPrompt.previewText}
                    </div>

                    {/* Paywall Interception Barrier or Unlocked Full Stream */}
                    {!isUnlocked ? (
                      <div
                        ref={paywallCardRef}
                        className="rounded-xl bg-white border border-slate-200 shadow-sm overflow-hidden"
                      >
                        {/* Wire Header: HTTP 402 Status Bar */}
                        <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-[11px] font-mono">
                          <div className="flex items-center gap-2">
                            <span className="w-2 h-2 rounded-full bg-red-500" />
                            <span className="text-red-700 font-semibold">HTTP/1.1 402 Payment Required</span>
                            <span className="text-slate-400 hidden sm:inline">•</span>
                            <span className="text-slate-500 hidden sm:inline">application/problem+json</span>
                          </div>
                          <span className="text-amber-700 text-[10px] uppercase tracking-wider font-semibold bg-amber-50 px-1.5 py-0.2 rounded border border-amber-200">
                            Challenge Active
                          </span>
                        </div>

                        {/* Interactive Paywall Trigger Card */}
                        <div className="p-6 sm:p-7 relative z-10 max-w-lg mx-auto flex flex-col items-center text-center">
                          <div className="w-9 h-9 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-700 mb-3">
                            <Lock className="w-4.5 h-4.5" />
                          </div>

                          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-red-50 border border-red-200 text-red-700 text-[11px] font-mono font-semibold mb-2">
                            <span>HTTP 402 PAYMENT REQUIRED</span>
                          </div>

                          <h3 className="text-lg font-semibold text-slate-900 tracking-[-0.025em] font-display">
                            Pay per request with shielded Zcash
                          </h3>

                          <p className="mt-2 text-xs sm:text-sm text-slate-600 leading-relaxed font-sans">
                            This API endpoint requires an exact micropayment. Pay from any Zcash wallet using a standard ZIP-321 payment request.
                          </p>

                          <div className="mt-4 p-3 rounded-lg bg-slate-50 border border-slate-200 w-full flex items-center justify-between text-xs font-mono">
                            <div className="text-left">
                              <span className="text-[10px] text-slate-500 uppercase block">Required Amount</span>
                              <span className="font-bold text-slate-900 text-sm tabular-nums">0.001 TAZ</span>
                              <span className="text-slate-500 text-[11px] ml-1 tabular-nums">(100,000 zatoshis)</span>
                            </div>
                            <div className="text-right">
                              <span className="text-[10px] text-slate-500 uppercase block">Encoding</span>
                              <span className="text-slate-800 text-xs font-semibold">ZIP-321 Base64url Memo</span>
                            </div>
                          </div>

                          <button
                            onClick={() => onTriggerPaywall(selectedPrompt.query)}
                            className="mt-5 w-full py-2.5 px-5 rounded-md font-medium text-xs sm:text-sm text-white bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 transition-colors shadow-sm flex items-center justify-center gap-2 cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none"
                          >
                            <Unlock className="w-4 h-4" />
                            <span>Unlock with Shielded Zcash (0.001 TAZ)</span>
                          </button>

                          <p className="mt-3 text-[11px] text-slate-500 font-sans">
                            Testnet challenge mode and Standalone Simulator available in paywall dialog (no real Mainnet checkout).
                          </p>
                        </div>

                      </div>
                    ) : (
                      /* Unlocked Document Section (Typewriter word-by-word streaming) */
                      <div
                        ref={streamingContainerRef}
                        className="p-5 rounded-xl bg-white border border-emerald-300 font-mono text-xs sm:text-[13px] text-slate-800 leading-relaxed select-text relative shadow-xs"
                      >
                        {/* Header badge inside unlocked text */}
                        <div className="flex flex-wrap items-center justify-between pb-3 mb-3 border-b border-emerald-100 text-[11px] text-emerald-800 gap-2">
                          <span className="flex items-center gap-1.5 font-semibold">
                            <Unlock className="w-3.5 h-3.5 text-emerald-600" />
                            <span>API RESPONSE STREAM UNLOCKED</span>
                            <span className="text-slate-500 font-normal">
                              (Token: {effectiveSessionId})
                            </span>
                          </span>

                          <div className="flex items-center gap-2">
                            {isStreamingText ? (
                              <button
                                onClick={handleFastForwardStream}
                                className="px-2 py-0.5 rounded bg-emerald-100 hover:bg-emerald-200 text-emerald-900 flex items-center gap-1 text-[10px] cursor-pointer font-medium"
                                title="Skip typewriter effect"
                              >
                                <FastForward className="w-3 h-3" />
                                Instant Reveal
                              </button>
                            ) : null}

                            <button
                              onClick={copyFullResponse}
                              className="flex items-center gap-1 text-slate-600 hover:text-slate-900 transition-colors cursor-pointer text-xs"
                            >
                              {copiedResponse ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                              {copiedResponse ? 'Copied' : 'Copy output'}
                            </button>
                          </div>
                        </div>

                        {/* Word-by-word Typewriter Text Output */}
                        <div className="whitespace-pre-wrap leading-relaxed text-slate-800">
                          {lockedWords.slice(0, displayedWordsCount).join(' ')}
                          {isStreamingText && (
                            <span className="inline-block w-1.5 h-4 bg-emerald-600 ml-1 animate-pulse align-middle" />
                          )}
                        </div>

                        {/* Stream status footer */}
                        <div className="mt-4 pt-3 border-t border-emerald-100 flex flex-wrap items-center justify-between text-[11px] text-slate-600 gap-2 font-sans">
                          <div className="flex items-center gap-2">
                            {isStreamingText ? (
                              <span className="flex items-center gap-1 text-amber-700 font-mono">
                                <Radio className="w-3 h-3 animate-pulse" />
                                Streaming response payload...
                              </span>
                            ) : (
                              <span className="text-emerald-700 font-mono font-medium">
                                {backendHealth.online && backendHealth.scannerReady
                                  ? '✓ Stream Complete · Testnet note confirmed'
                                  : '✓ Stream Complete · Simulation complete (no real payment)'}
                              </span>
                            )}
                          </div>
                          <span className="text-slate-500 text-[11px]">HTTP 200 OK</span>
                        </div>
                      </div>
                    )}

                  </div>
                </div>

              </div>
            )}

            {/* VIEW MODE 2: DECODED 512-BYTE MEMO INSPECTOR FOR JUDGES */}
            {viewMode === 'memo-inspector' && (
              <div className="space-y-6 font-mono text-xs">

                {/* Intro notice for judges */}
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex items-start gap-3">
                  <div className="p-2 rounded-lg bg-emerald-100 text-emerald-700 shrink-0">
                    <KeyRound className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 font-display flex items-center gap-2">
                      <span>ZIP-321 Base64url Memo &amp; Watch-Only UFVK Verification</span>
                      <span className="text-[10px] bg-emerald-100 text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded font-mono">
                        Spec Compliant
                      </span>
                    </h3>
                    <p className="text-xs text-slate-600 mt-1 leading-relaxed font-sans">
                      Under ZIP-321, payment request URIs require the <code className="text-emerald-800 font-semibold">memo=</code> parameter to be Base64url-encoded without padding (RFC 4648 §5).
                      The Rust/Zingo watch-only sidecar uses a <strong>Unified Full Viewing Key (UFVK)</strong> to detect incoming Orchard transfers and decrypt the memo while holding zero spending keys or spending authority.
                    </p>
                  </div>
                </div>

                {/* Grid comparing Public Ledger vs Decrypted Gateway State */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">

                  {/* Left: What Public Blockchain Observers See */}
                  <div className="p-4 rounded-xl bg-white border border-slate-200 space-y-3 shadow-2xs">
                    <div className="flex items-center justify-between pb-2 border-b border-slate-100">
                      <span className="text-[11px] font-semibold text-slate-800 uppercase tracking-wider flex items-center gap-1.5 font-sans">
                        <EyeOff className="w-3.5 h-3.5 text-slate-500" />
                        1. Public Blockchain Observers See
                      </span>
                      <span className="text-[10px] text-slate-500 font-mono">Orchard Shielded</span>
                    </div>

                    <div className="space-y-2 text-[11px]">
                      <div className="flex justify-between py-1 border-b border-slate-50">
                        <span className="text-slate-500">Sender Address:</span>
                        <span className="text-emerald-700 font-semibold">Concealed (Orchard pool)</span>
                      </div>
                      <div className="flex justify-between py-1 border-b border-slate-50">
                        <span className="text-slate-500">Recipient Address:</span>
                        <span className="text-emerald-700 font-semibold">Concealed (Note commitment)</span>
                      </div>
                      <div className="flex justify-between py-1 border-b border-slate-50">
                        <span className="text-slate-500">Transaction Value:</span>
                        <span className="text-emerald-700 font-semibold">Concealed (Pedersen commitment)</span>
                      </div>
                      <div className="flex justify-between py-1 border-b border-slate-50">
                        <span className="text-slate-500">Payload Encryption:</span>
                        <span className="text-slate-700 font-mono">ChaCha20-Poly1305 (512-byte memo)</span>
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
                        <span>ZIP-321 Base64url Memo Parameter:</span>
                        <button
                          onClick={() => {
                            navigator.clipboard.writeText(base64urlMemo);
                            setCopiedZipUri(true);
                            setTimeout(() => setCopiedZipUri(false), 2000);
                          }}
                          className="text-emerald-700 hover:underline cursor-pointer flex items-center gap-1 text-[10px] font-semibold"
                        >
                          {copiedZipUri ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                          {copiedZipUri ? 'Copied' : 'Copy Base64url'}
                        </button>
                      </div>
                      <div className="p-2 rounded bg-slate-50 border border-slate-200 text-[10px] text-emerald-800 font-mono break-all select-all">
                        {base64urlMemo}
                      </div>
                    </div>
                  </div>

                  {/* Right: What Watch-Only UFVK Sidecar Decrypts */}
                  <div className="p-4 rounded-xl bg-white border border-emerald-300 space-y-3 shadow-2xs">
                    <div className="flex items-center justify-between pb-2 border-b border-emerald-100">
                      <span className="text-[11px] font-semibold text-emerald-800 uppercase tracking-wider flex items-center gap-1.5 font-sans">
                        <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                        2. Watch-Only Sidecar Decrypts via UFVK
                      </span>
                      <span className="text-[10px] text-emerald-800 font-mono">Zero Spending Keys</span>
                    </div>

                    <div className="space-y-2 text-[11px]">
                      <div className="flex justify-between py-1 border-b border-slate-50">
                        <span className="text-slate-500">Key Type:</span>
                        <span className="text-emerald-800 font-mono font-medium">Unified Full Viewing Key (UFVK)</span>
                      </div>
                      <div className="flex justify-between py-1 border-b border-slate-50">
                        <span className="text-slate-500">Spending Authority:</span>
                        <span className="text-slate-700 font-medium">None (Zero spending keys)</span>
                      </div>
                      <div className="flex justify-between py-1 border-b border-slate-50">
                        <span className="text-slate-500">Extracted Session Memo:</span>
                        <span className="text-emerald-800 font-semibold">{plaintextMemo}</span>
                      </div>
                      <div className="flex justify-between py-1 border-b border-slate-50">
                        <span className="text-slate-500">Replay Protection:</span>
                        <span className="text-emerald-800 font-semibold">Turso txid uniqueness lock</span>
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
                        <span>Decoded Plaintext UTF-8 Memo:</span>
                        <button
                          onClick={() => {
                            navigator.clipboard.writeText(plaintextMemo);
                            setCopiedMemo(true);
                            setTimeout(() => setCopiedMemo(false), 2000);
                          }}
                          className="text-emerald-700 hover:underline cursor-pointer flex items-center gap-1 text-[10px] font-semibold"
                        >
                          {copiedMemo ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                          {copiedMemo ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      <div className="p-2 rounded bg-emerald-50/50 border border-emerald-200 text-[11px] text-emerald-900 font-semibold break-all select-all font-mono">
                        {plaintextMemo}
                      </div>
                    </div>
                  </div>

                </div>

                {/* Important Technical & Privacy Clarification */}
                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700 font-sans flex items-start gap-2.5">
                  <AlertCircle className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    <strong>Technical Clarification for Auditors:</strong> Shielded Zcash can hide transaction details from public blockchain observers when shielded transactions are used. It does not make API use anonymous: the API provider can see the request it receives and may receive the caller’s IP address and connection metadata. CloakPay’s hosted UI demo simulates payment verification; live Mainnet end-to-end Orchard payment settlement has not yet been executed on-chain.
                  </p>
                </div>

                {/* Structured Payload Breakdown Table */}
                <div className="p-4 rounded-xl bg-white border border-slate-200 space-y-3 shadow-2xs">
                  <h4 className="text-xs font-semibold text-slate-800 uppercase tracking-wider font-sans">
                    Structured 512-Byte Memo Schema (@cloakpay/express)
                  </h4>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 text-slate-500 text-[11px]">
                          <th className="py-2 px-3">Field</th>
                          <th className="py-2 px-3">Value</th>
                          <th className="py-2 px-3">Purpose</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        <tr>
                          <td className="py-2 px-3 text-emerald-700 font-medium">Network Prefix</td>
                          <td className="py-2 px-3 text-slate-700">cp_testnet_ / cp_mainnet_</td>
                          <td className="py-2 px-3 text-slate-500">Network-scoped prefix matched by the UFVK watch-only sidecar</td>
                        </tr>
                        <tr>
                          <td className="py-2 px-3 text-emerald-700 font-medium">Challenge Memo</td>
                          <td className="py-2 px-3 text-slate-900 font-semibold">{plaintextMemo}</td>
                          <td className="py-2 px-3 text-slate-500">128-bit session entropy binding note to HTTP request</td>
                        </tr>
                        <tr>
                          <td className="py-2 px-3 text-emerald-700 font-medium">Amount</td>
                          <td className="py-2 px-3 text-slate-700 tabular-nums">0.001 TAZ (100,000 zatoshis)</td>
                          <td className="py-2 px-3 text-slate-500">Exact integer zatoshi amount verified on-chain</td>
                        </tr>
                        <tr>
                          <td className="py-2 px-3 text-emerald-700 font-medium">Confirmations</td>
                          <td className="py-2 px-3 text-slate-700">1 (Testnet) / 6 (Mainnet)</td>
                          <td className="py-2 px-3 text-slate-500">Minimum Orchard block confirmations before unlock</td>
                        </tr>
                        <tr>
                          <td className="py-2 px-3 text-emerald-700 font-medium">Replay Lock</td>
                          <td className="py-2 px-3 text-slate-700">TursoSessionStore (txid)</td>
                          <td className="py-2 px-3 text-slate-500">Atomic database-level txid uniqueness lock</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>

              </div>
            )}

            {/* VIEW MODE 3: HTTP 402 WIRE INSPECTOR */}
            {viewMode === 'inspector' && (
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 font-mono text-xs space-y-4">
                <div>
                  <div className="text-slate-700 text-[11px] font-semibold mb-1 uppercase tracking-wider flex items-center gap-1.5 font-sans">
                    <span className="w-2 h-2 rounded-full bg-emerald-600" />
                    1. Client Initial Request:
                  </div>
                  <pre className="p-3 rounded-lg bg-white border border-slate-200 text-slate-800 overflow-x-auto shadow-2xs">
{`POST /v1/legal/synthesize HTTP/1.1
Host: api.provider.com
Content-Type: application/json
Accept: text/event-stream

{
  "prompt": "${inputQuery.substring(0, 45)}..."
}`}
                  </pre>
                </div>

                <div>
                  <div className="text-amber-800 text-[11px] font-semibold mb-1 uppercase tracking-wider flex items-center gap-1.5 font-sans">
                    <span className="w-2 h-2 rounded-full bg-amber-500" />
                    2. Server Returns HTTP 402 Payment Required (@cloakpay/express):
                  </div>
                  <pre className="p-3 rounded-lg bg-amber-50/60 border border-amber-200 text-amber-950 overflow-x-auto text-[11px] shadow-2xs">
{`HTTP/1.1 402 Payment Required
Content-Type: application/json
WWW-Authenticate: Zcash-ZIP321 address="${sampleRecipientAddress}", amount="0.001", memo="${base64urlMemo}"

{
  "error": "Payment Required",
  "status": 402,
  "network": "Zcash Testnet",
  "pricing": { "amountZatoshis": 100000, "amountZEC": "0.001", "token": "TAZ" },
  "session": {
    "sessionId": "${effectiveSessionId}",
    "memo": "${plaintextMemo}",
    "zip321Uri": "${fullZip321Uri}"
  }
}`}
                  </pre>
                  <p className="mt-1.5 text-[11px] text-slate-500 font-sans">
                    <code>WWW-Authenticate: Zcash-ZIP321</code> is CloakPay’s application-level challenge scheme built on HTTP 402 (RFC 9110 §15.5.3) and ZIP-321 URIs.
                  </p>
                </div>

                {isUnlocked && (
                  <div>
                    <div className="text-emerald-800 text-[11px] font-semibold mb-1 uppercase tracking-wider flex items-center gap-1.5 font-sans">
                      <span className="w-2 h-2 rounded-full bg-emerald-600" />
                      3. Client Retries with X-CloakPay-Session; Sidecar Verifies via UFVK &amp; Middleware Returns 200 OK:
                    </div>
                    <pre className="p-3 rounded-lg bg-emerald-50/60 border border-emerald-200 text-emerald-950 overflow-x-auto text-[11px] shadow-2xs">
{`// Retry header: X-CloakPay-Session: ${effectiveSessionId}
// Sidecar checks Orchard note via UFVK -> TursoSessionStore locks txid
HTTP/1.1 200 OK
Content-Type: application/json
Cache-Control: no-cache, no-store`}
                    </pre>
                  </div>
                )}
              </div>
            )}

            {/* Input Form at Bottom */}
            <form onSubmit={handleRunQuery} className="mt-6 pt-5 border-t border-slate-200 flex items-center gap-3">
              <div className="relative flex-1">
                <input
                  type="text"
                  value={inputQuery}
                  onChange={(e) => setInputQuery(e.target.value)}
                  placeholder="Enter a prompt to test the paid API flow..."
                  className="w-full pl-4 pr-12 py-2.5 rounded-lg bg-white border border-slate-200/90 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 text-sm text-slate-900 placeholder-slate-400 font-sans outline-none transition-all shadow-2xs"
                />
                <button
                  type="submit"
                  disabled={isGenerating}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 rounded-md bg-emerald-50 hover:bg-emerald-100 text-emerald-700 transition-colors cursor-pointer disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none"
                  aria-label="Submit Question"
                >
                  <Send className="w-4 h-4" />
                </button>
              </div>

              {isUnlocked && (
                <button
                  type="button"
                  onClick={handleResetDemo}
                  title="Reset demo session"
                  className="p-2.5 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 text-slate-500 hover:text-slate-900 transition-colors cursor-pointer shadow-2xs focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none"
                >
                  <RotateCcw className="w-4 h-4" />
                </button>
              )}
            </form>

          </div>

        </div>

      </div>
    </section>
  );
}
