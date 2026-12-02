/**
 * PR #342 (owner directives 2026-12-01). Every public statement on the Privacy Policy about processors, Deep Research
 * recipients, audit retention and training is pinned to the code that makes it true, so the policy cannot drift from
 * Production. Code-side invariants stay even where they would also pass against the old policy: they fail if the code
 * changes underneath the policy.
 */
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import PrivacyPage from "@/app/privacy/page";
import HelpPage from "@/app/help/page";

const ROOT = path.resolve(__dirname, "../../..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const text = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const privacy = text(renderToStaticMarkup(<PrivacyPage />));
const listFiles = (dir: string): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? e.name === "__tests__" || e.name === "node_modules"
        ? []
        : listFiles(path.join(dir, e.name))
      : /\.tsx?$/.test(e.name)
        ? [path.join(dir, e.name)]
        : []
  );
const filesMatching = (files: string[], re: RegExp) => files.filter((rel) => re.test(src(rel)));

describe("own-use training commitment, kept separate from providers", () => {
  it("states ConvergePanel's own policy and says it does not describe the providers", () => {
    expect(privacy).toContain(
      "ConvergePanel does not use the content you submit, or the results, to train or fine-tune AI models. This is our own policy. It does not describe the AI providers"
    );
  });
  it("no training or fine-tuning code path exists in any provider caller", () => {
    const files = [...listFiles("lib/connectors"), ...listFiles("lib/adaptiveSchema"), "app/api/synthesize-panel/route.ts", "lib/panel.ts"];
    expect(files.length).toBeGreaterThan(10);
    expect(filesMatching(files, /fine[_-]?tun(e|ing)|training_file|\/v1\/files|\/fine_tuning\//i)).toEqual([]);
  });
});

describe("provider training wording (owner ruling B: qualified only)", () => {
  it("defers provider training and retention to each provider's terms and our account settings", () => {
    expect(privacy).toContain(
      "How each provider processes and retains it, and whether it may be used for training, is governed by that provider's terms and our account settings with that provider."
    );
  });
  it("states only the verified Gemini and X.AI facts", () => {
    expect(privacy).toContain("For Google (Gemini), we use the paid service, under which Google states that it does not use prompts to improve its products.");
    // R3-NIT-8: the 30-day figure is attributed to X.AI's published terms, not to our account console.
    expect(privacy).toContain(
      "For X.AI, our account is not enrolled in data sharing and zero data retention is not enabled for it; X.AI's published terms state that it keeps API requests and responses for 30 days."
    );
    expect(privacy).not.toMatch(/so X\.AI's standard 30-day retention applies/);
  });
  it("makes no categorical claim about every provider account's training setting", () => {
    expect(privacy).not.toMatch(/not opted in to any provider/i);
    expect(privacy).not.toMatch(/(all|every|none of the) (five )?(AI )?providers?[^.]*(train|opt)/i);
    expect(privacy).not.toMatch(/providers? (do|will) not (use|train)/i);
  });
});

describe("Deep Research recipients (MAJOR-1)", () => {
  it("discloses OpenAI synthesis with Anthropic fallback, sending the question and the models' answers", () => {
    expect(privacy).toContain(
      "For the combined report on a standard run, your question, your context and the selected models' answers are sent to OpenAI, with Anthropic used if that fails."
    );
    expect(privacy).toContain(
      "Deep Research can also send your question, any context you add and the models' answers to providers you did not select, depending on how the run is processed."
    );
  });
  it("the combined report is built server-side by OpenAI, falling back to Anthropic", () => {
    const route = src("app/api/synthesize-panel/route.ts");
    expect(route).toMatch(/new OpenAI\(/);
    expect(route).toMatch(/chat\.completions\.create\(/);
    expect(route).toMatch(/new Anthropic\(/);
    expect(route).toMatch(/CLAUDE_SYNTHESIS_MODEL = "claude-/);
  });
  it("the synthesis payload carries the user's context: question is composed with questionContext (R2-MAJOR-1)", () => {
    expect(src("lib/synthesis/authoritativeRunInputs.ts")).toMatch(/question: composeSynthesisQuestion\(question, questionContext\)/);
    expect(src("app/api/synthesize-panel/route.ts")).toMatch(/authoritative\.value\.question/);
  });
  it("the combined report is triggered automatically for non-adaptive runs with at least two answers", () => {
    expect(src("app/page.tsx")).toMatch(/successfulCount >= 2 && !\(data as any\)\.adaptive\)[\s\S]{0,300}generateSynthesisAutomatically\(/);
  });
  it("discloses the three classification outcomes and the early return (R4-F3)", () => {
    expect(privacy).toContain(
      "For accounts using our structured result formats, your question is first sent to Google (Gemini) to classify it, before the processing path is chosen (a question classified very recently may reuse that earlier result); your context is not included in this step."
    );
    expect(privacy).toContain(
      "If the question fits a structured format, the run uses it, and your question and the models' answers may also be sent to Google (Gemini) to compare and summarise them."
    );
    expect(privacy).toContain("If Google (Gemini) cannot classify the question, we use our general structured format and the run continues the same way.");
    expect(privacy).toContain(
      "If the question does not fit any format we offer, the run stops after classification and your question is not sent to any other AI provider."
    );
    expect(privacy).toContain(
      "Only if this planning step itself fails unexpectedly does the run continue as a standard run, including the combined report described above."
    );
    expect(privacy).not.toMatch(/structured result formats instead|otherwise the run continues as a standard run/i);
  });
  it("classifier failure falls back to the active general format, and classifications are cached", () => {
    const c = src("lib/adaptiveSchema/classifier.ts");
    expect(c).toMatch(/return fallbackAfterFailure\("connector_error", trimmedQuery\);/);
    expect(c).toMatch(/const base = genericFallback\(reason\);/);
    expect(c).toMatch(/const cached = classificationCache\.get\(cacheKey\);/);
    expect(src("lib/adaptiveSchema/schemaRegistry.ts")).toMatch(/generic: \{\s*id: "generic",[\s\S]{0,200}implementationStatus: "active"/);
  });
  it("execution order in code: classification (question only) happens inside planning, before routing decides the path", () => {
    const orch = src("lib/adaptiveSchema/orchestrate.ts");
    expect(orch).toMatch(/const classification = await classifyQuery\(question\);\s*const routing = routeClassifiedQuery\(classification\);/);
    const route = src("app/api/run-panel/route.ts");
    expect(route).toMatch(/if \(adaptiveSchemasAdmission\.admitted\) \{[\s\S]{0,200}planAdaptiveRun\(trimmedQuestion, selectedModels as ModelId\[\], context\)/);
    expect(route).toMatch(/Adaptive planning failed, continuing with legacy prompt/);
    expect(src("lib/adaptiveSchema/classifier.ts")).toMatch(/export async function classifyQuery\(query: string\)/);
  });
  it("the Gemini classifier receives only the question; comparison and synthesis receive the answers", () => {
    expect(src("lib/adaptiveSchema/classifier.ts")).toMatch(/callGemini\(trimmedQuery, null, GEMINI_API_KEY/);
    expect(src("lib/adaptiveSchema/biasDetection.ts")).toContain("callGemini(`Question: \"${question}\"\\n\\n${responsesBlock}`");
    for (const rel of ["lib/adaptiveSchema/alignment.ts", "lib/adaptiveSchema/coverageAudit.ts", "lib/adaptiveSchema/synthesisReport.ts"]) {
      expect(src(rel)).toMatch(/callGemini\(userMessage, null, GEMINI_API_KEY/);
    }
  });
  it("describes DeepSeek as configuration-dependent and not configured today", () => {
    expect(privacy).toContain(
      "Our software also supports sending your question and context to DeepSeek as a backup when a selected provider fails, but only if that backup is configured; it is not configured in our service today."
    );
  });
  it("the DeepSeek backup is gated on DEEPSEEK_API_KEY from the environment, and only in the Deep Research panel", () => {
    expect(src("lib/panel.ts")).toMatch(/const dsKey = DEEPSEEK_API_KEY;\s*if \(!dsKey\) \{/);
    expect(src("lib/panel.ts")).toMatch(/callDeepSeek\(question, modelId, dsKey, context\)/);
    expect(src("lib/env.ts")).toMatch(/export const DEEPSEEK_API_KEY = process\.env\.DEEPSEEK_API_KEY;/);
    const callers = filesMatching([...listFiles("lib"), ...listFiles("app")], /callDeepSeek\(/).filter((f) => !f.endsWith("connectors/deepseek.ts"));
    expect(callers).toEqual(["lib/panel.ts"]);
    expect(src("lib/verification/runClaimVerificationPanel.ts")).not.toMatch(/deepseek|from "@\/lib\/panel"/i);
  });
});

describe("processors match the deployed integrations", () => {
  it("Sentry: replay rates and masking stated as configured, and no account identity", () => {
    expect(privacy).toContain("browser session recordings of about 5% of sessions plus every session in which an error occurs");
    expect(privacy).toContain("Recordings mask all on-screen text and inputs and do not include network request or response contents");
    expect(privacy).toContain("We do not send your account identity to Sentry.");
    expect(privacy).not.toMatch(/small sample of browser session recordings/i);
    const client = src("instrumentation-client.ts");
    expect(client).toMatch(/replaysSessionSampleRate:\s*0\.05/);
    expect(client).toMatch(/replaysOnErrorSampleRate:\s*1\.0/);
    expect(client).toMatch(/maskAllText:\s*true/);
    expect(client).toMatch(/maskAllInputs:\s*true/);
    expect(client).toMatch(/networkDetailAllowUrls:\s*\[\]/);
    for (const rel of ["instrumentation-client.ts", "sentry.server.config.ts", "sentry.edge.config.ts"]) {
      expect(src(rel)).toMatch(/sendDefaultPii:\s*false/);
    }
    expect(filesMatching([...listFiles("lib"), ...listFiles("app"), ...listFiles("components")], /Sentry\.setUser\(/)).toEqual([]);
  });
  it("PostHog: account ID, usage, errors, billing, category only; no question or claim text; no recording", () => {
    expect(privacy).toContain(
      "PostHog receives your account ID, your IP address and browser information, the pages you visit and which features you use, browser error reports, subscription and plan events, your onboarding answers (role, intended use, expected usage and, if given, how you heard about us) as properties of an onboarding event, and the category of a research question, but not the text of your questions or claims."
    );
    expect(privacy).toContain("Page text is masked and session recording is off.");
    const ph = src("components/PostHogProvider.tsx");
    expect(ph).toMatch(/disable_session_recording:\s*true/);
    expect(ph).toMatch(/mask_all_text:\s*true/);
    expect(ph).toMatch(/capture_exceptions:\s*true/);
    for (const rel of ["app/login/page.tsx", "app/signup/page.tsx"]) expect(src(rel)).toMatch(/posthog\.identify\(user\.uid\);/);
    expect(src("lib/telemetry/analyticsProxy.ts")).toMatch(/"user-agent", "x-forwarded-for"/);
    expect(ph).toMatch(/capture_pageleave:\s*true/);
    expect(src("lib/adaptiveSchema/analytics.ts")).not.toMatch(/\b(question|claim|query|claimText|rawText)\s*:/);
  });
  it("names Vercel, and the real senders of each email: Firebase (auth), Resend (invitations), Microsoft 365 (support)", () => {
    expect(privacy).toMatch(/Vercel: Hosting/);
    expect(privacy).toContain(
      "Firebase (Google) sends verification and password-reset emails; Resend sends workspace invitation emails, including the invitee's address, the workspace name and the inviter's name; Microsoft 365 handles email you send to support."
    );
    const inv = src("lib/email/workspaceInvitations.ts");
    expect(inv).toMatch(/const payload = \{ from: TRANSACTIONAL_EMAIL_FROM, to: args\.to, subject, html, text \};/);
    expect(inv).toMatch(/workspaceName: args\.workspaceName, inviterName: args\.inviterName/);
    expect(privacy).not.toMatch(/Resend sends account/i);
    expect(src("lib/client/emailVerificationSend.ts")).toMatch(/sendEmailVerification\(/);
    expect(src("app/reset-password/page.tsx")).toMatch(/sendPasswordResetEmail\(/);
    const resendUsers = filesMatching([...listFiles("lib"), ...listFiles("app")], /api\.resend\.com|from "resend"|RESEND_API_KEY/).filter((f) => f !== "lib/env.ts");
    expect(resendUsers).toEqual(["lib/email/workspaceInvitations.ts"]);
  });
});

describe("video payload to providers (R3-MAJOR-1)", () => {
  it("discloses frames plus the technical details, always-sent vs when-present, and what is not sent", () => {
    expect(privacy).toContain(
      "Only extracted frame images, the file name you selected, the video's technical details and any frame-extraction warnings from your browser (for example, that a frame could not be read) are transmitted to our servers"
    );
    expect(privacy).toContain("The frames and the technical details are sent to OpenAI, Anthropic and Google for every video, whichever models you select");
    expect(privacy).toContain(
      "The technical details always include the duration, resolution, codec, frame rate, file size, format and whether the video has audio, and, when the file contains them, its creation date, encoding software and camera or device model, together with our automated observations about these details."
    );
    expect(privacy).toContain("The file name, the extraction warnings, the video file itself and its audio are not sent to these providers.");
  });
  it("frame-extraction warnings (R7-F4): sent by the browser, stored and shown with the result, never in the provider prompt", () => {
    expect(src("lib/video/extractFramesClient.ts")).toMatch(/warnings\.push\(`Seek failed or timed out at \$\{ts\}s; skipped\.`\)/);
    const route = src("app/api/verify-video/route.ts");
    expect(route).toMatch(/const clientWarningsIn = payload\.warnings;/);
    expect(route.match(/warnings: allWarnings,/g)).toHaveLength(2); // stored result document + response
    expect(src("components/verification/VideoVerificationResultView.tsx")).toMatch(/data\.warnings\.map\(/);
    // Only the count reaches execution (a score penalty); the prompt builder never receives the warnings.
    expect(src("lib/video/videoVerificationExecution.ts")).toMatch(/if \(allWarnings\.length > 2\)/);
    expect(src("lib/video/videoVerificationPrompt.ts")).not.toMatch(/warning/i);
    expect(privacy).toContain("the video metadata your browser provides, any frame-extraction warnings, each AI model's verdict");
  });
  it("the provider prompt carries exactly those fields; optional ones fall back to 'Not available'; no file name", () => {
    const p = src("lib/video/videoVerificationPrompt.ts");
    for (const f of ["metadata.duration", "metadata.width", "metadata.height", "metadata.codec", "metadata.frameRate", "metadata.fileSize", "metadata.format", "metadata.hasAudio"]) {
      expect(p).toMatch(new RegExp("\\$\\{\\(?" + f.replace(".", "\\.")));
    }
    expect(p).toContain('${metadata.createdAt || "Not available"}');
    expect(p).toContain('${metadata.encodingSoftware || "Not available"}');
    expect(p).toContain('${metadata.cameraModel || "Not available"}');
    expect(p).toMatch(/metadataAnalysis\.flags\.map/);
    expect(p).not.toMatch(/fileName/);
  });
  it("the provider calls send only the prompt text and JPEG frames (no video file, no audio)", () => {
    const v = src("lib/video/visionCalls.ts");
    expect(v).toMatch(/data:image\/jpeg;base64,\$\{f\.base64\}/);
    expect(v).toMatch(/media_type: "image\/jpeg"|media_type: 'image\/jpeg'/);
    expect(v).toMatch(/mimeType: "image\/jpeg"/);
    expect(v).not.toMatch(/input_audio|audio\/|video\/mp4|video_url/);
    expect(src("lib/video/videoVerificationExecution.ts")).toMatch(/const prompt = buildVideoVerificationPrompt\(metadata, metadataAnalysis, frames\.length\);/);
  });
});

describe("account-admin audit snapshots (R3-MINOR-3)", () => {
  it("createUserSnapshot keeps plan, Stripe identifiers and entitlements; override keeps a staff reason", () => {
    const a = src("lib/admin/auditLog.ts");
    for (const k of ["plan:", "stripeCustomerId:", "stripeSubscriptionId:", "currentPeriodEnd:", "entitlements:"]) expect(a).toContain(k);
    expect(src("app/api/admin/users/[uid]/override/route.ts")).toMatch(/metadata: \{ plan: validatedPlan, reason,/);
  });
});

describe("onboarding answers: profile and analytics (R4-F2)", () => {
  it("section 2 discloses the profile answers, and the code stores exactly those fields", () => {
    expect(privacy).toContain(
      "Profile Information: Your answers during onboarding: your role, how you intend to use ConvergePanel, how often you expect to use it and, if you tell us, how you heard about us. These are stored in your account profile."
    );
    const o = src("app/onboarding/page.tsx");
    for (const k of ["onboardingRole: role", "primaryUseCase: useCase", "expectedUsage: usage", "referralSource: referral || undefined"]) expect(o).toContain(k);
  });
  it("the PostHog onboarding event carries the same four answers", () => {
    expect(src("app/onboarding/page.tsx")).toMatch(
      /posthog\.capture\("onboarding_completed", \{\s*role,\s*use_case: useCase,\s*usage_frequency: usage,\s*referral_source: referral \|\| undefined,\s*\}\)/
    );
  });
});

describe("Help page agrees with the policy on video storage (R4-F1)", () => {
  it("discloses the stored file name, technical details and account email, and links to the policy", () => {
    const helpHtml = renderToStaticMarkup(<HelpPage />);
    const help = text(helpHtml);
    expect(help).toContain(
      "We save the analysis results, the file name you selected, the video's technical details and your account email with the result (see section 5 of our Privacy Policy"
    );
    expect(helpHtml).toMatch(/href="\/privacy"/);
    expect(help).not.toMatch(/only analysis results and structured metadata are saved/i);
    expect(privacy).toContain("We store the analysis results, the file name you selected");
    expect(privacy).toContain("and your account email with the result");
  });
});

describe("browser extension wording (superseded in round 6 by privacyPolicyExtension.spec.tsx)", () => {
  it("never presents the unreleased fragment hand-off as how the extension works today", () => {
    expect(privacy).not.toMatch(/the highlighted text is passed in the address fragment/i);
    expect(privacy).toContain("We have not verified whether that version was distributed through the Chrome Web Store.");
  });
});

describe("claim record contents (round-2 MINOR-4)", () => {
  it("the stored claim record includes the counts-only audit bundle that the policy now discloses", () => {
    expect(privacy).toContain("a technical record of how the check ran (counts, statuses and scores)");
    expect(src("lib/firestore/verifications.ts")).toMatch(/auditBundle: AuditBundle;/);
    expect(src("lib/verification/auditBundle.ts")).toMatch(/claimCharCount: number;/);
  });
});

describe("audit retention (MAJOR-2)", () => {
  it("discloses every audit content class, no automatic expiry, and that account deletion does not remove them", () => {
    expect(privacy).toContain("Audit entries kept for governance and security have no automatic expiry date and are not removed by account deletion.");
    expect(privacy).toContain("Different audit and activity records keep different information, and not every entry holds every item.");
    expect(privacy).toContain(
      "When our staff change your account, plan or subscription, the record also keeps before-and-after snapshots of your plan, billing and subscription details, including Stripe customer and subscription identifiers, and the staff member's free-text note."
    );
    expect(privacy).toContain("Staff notes are written by our staff, not by you, but are kept in the same way as the rest of the record.");
    expect(privacy).toContain("the first 200 characters of a question or claim you submitted");
    expect(privacy).toContain("email addresses and account identifiers");
    expect(privacy).toContain("your full research question (in team workspace entries)");
    expect(privacy).toContain("review comments and conditions and policy comments in full");
    expect(privacy).toContain("video file names and video details");
    expect(privacy).toContain("project names");
    expect(privacy).not.toMatch(/audit entries[^.]*(expire|deleted after|kept for (a|up to)|limited period)/i);
    expect(privacy).not.toMatch(/limited excerpts?/i);
  });
  it("every admin_audit_logs writer that carries submitted text cuts it to 200 characters", () => {
    expect(src("lib/governance/auditLog.ts")).toMatch(/question\.trim\(\)\.substring\(0, 200\)/);
    expect(src("lib/governance/governanceAuditRow.ts")).toMatch(/question\.trim\(\)\.substring\(0, 200\)/);
    expect(src("app/api/admin/runs/[runId]/route.ts")).toMatch(/String\(prev\.question \?\? prev\.claim \?\? prev\.query \?\? ""\)\.slice\(0, 200\)/);
    expect(src("app/api/governance/audit/backfill/route.ts")).toMatch(/String\(data\.question \?\? data\.claim \?\? ""\)\.slice\(0, 200\)/);
  });
  it("workspace audit rows store the full question, untruncated", () => {
    const snap = src("lib/workspaces/reportReviewWorkspaceAudit.ts");
    expect(snap).toMatch(/export const WORKSPACE_AUDIT_COLLECTION = "workspaceMembershipEvents";/);
    expect(snap).toMatch(/return typeof q === "string" && q\.trim\(\)\.length > 0 \? q : null;/);
    expect(src("lib/firestore/teamRunSnapshots.ts")).toMatch(/runQuestion: built\.payload\.question as string/);
    expect(src("lib/projects/setTeamRunAssignee.ts")).toMatch(/runQuestion: safeRunQuestion\(runData\.question\)/);
  });
  it("audit collections have no TTL policy in the Firestore configuration", () => {
    const cfg = JSON.parse(src("firestore.indexes.json")) as { fieldOverrides?: Array<{ collectionGroup: string; ttl?: boolean; indexes?: unknown }> };
    const ttl = (cfg.fieldOverrides ?? []).filter((f) => f.ttl).map((f) => f.collectionGroup);
    expect(ttl).toContain("admin_sessions");
    expect(ttl).not.toContain("admin_audit_logs");
    expect(ttl).not.toContain("workspaceMembershipEvents");
  });
});
