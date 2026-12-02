import type { Metadata } from "next";
import Link from "next/link";
import { PRIVACY_POLICY_LAST_UPDATED } from "@/lib/legal/privacyPolicyDate";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "How ConvergePanel collects, uses, and protects your data.",
  alternates: { canonical: "/privacy" },
  openGraph: { url: "https://convergepanel.com/privacy", title: "Privacy Policy | ConvergePanel" },
};

export default function PrivacyPage() {
  return (
    <main className="mx-auto max-w-3xl px-4 py-10 sm:py-14">
      <h1 className="text-3xl font-semibold text-cp-text mb-2">Privacy Policy</h1>
      <p className="text-sm text-cp-muted mb-10">Last updated: {PRIVACY_POLICY_LAST_UPDATED}</p>

      <div className="space-y-10">
        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">1. Introduction</h2>
          <p className="text-cp-muted mb-3">
            ConvergePanel (&quot;we&quot;, &quot;our&quot;, &quot;us&quot;) is committed to protecting your privacy. This
            Privacy Policy explains how we collect, use, and protect your information when you use
            the ConvergePanel web application or the ConvergePanel Verify browser extension.
          </p>
          <p className="text-cp-muted">
            This policy may be updated as we add features and improve our service.
          </p>
        </section>

        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">2. Information We Collect</h2>
          <p className="text-cp-muted mb-3">We collect the following information:</p>
          <ul className="list-disc list-inside text-cp-muted space-y-1 mb-3">
            <li><strong className="text-cp-text">Account Information:</strong> Email address, display name (if provided)</li>
            <li><strong className="text-cp-text">Profile Information:</strong> Your answers during onboarding: your role, how you
              intend to use ConvergePanel, how often you expect to use it and, if you tell us, how you heard about us. These are
              stored in your account profile.</li>
            <li><strong className="text-cp-text">Usage Data:</strong> Number of panel runs, selected models, question length (for analytics and quota management)</li>
            <li><strong className="text-cp-text">Technical Data:</strong> IP address, browser type, device information (for security and debugging)</li>
          </ul>
          {/* PC-1 (owner PP-01, 2026-11-25): replaces the false "we do not store the questions you ask or the AI responses"
              sentence. Each statement is traced in the PR body and evidence 2026-11-24-api1-prerequisites/06. This paragraph
              makes no deletion promise; deletion, audit retention, backups, processors and training are stated in sections
              3, 6 and 8, each pinned to code by the lib/legal specs. */}
          <p className="text-cp-muted">
            <strong className="text-cp-text">Content you submit and the results.</strong> We store the content you
            submit and the results the AI models return, so that we can provide your research history and reports and
            let you reopen them later. For Deep Research, this includes your question, any context you add, the answers
            the AI models return (shortened for storage when they are very long), the combined report and, where they
            apply, the review and governance records for the run. For Claim Verification, it includes the claim you
            submit (up to 2,000 characters), each AI model&apos;s structured result and a technical record of how the
            check ran (counts, statuses and scores). This policy does not promise
            that this content is deleted within any fixed period. For Video Verification, see section 5.
          </p>
        </section>

        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">3. How We Use Your Information</h2>
          <p className="text-cp-muted mb-3">We use your information to:</p>
          <ul className="list-disc list-inside text-cp-muted space-y-1 mb-3">
            <li>Provide and improve the ConvergePanel service</li>
            <li>Enforce usage quotas and plan limits</li>
            <li>Debug technical issues and improve reliability</li>
            <li>Send important service updates (via email)</li>
          </ul>
          <p className="text-cp-muted">
            We do <strong className="text-cp-text">not</strong> sell your data to third parties. We do{" "}
            <strong className="text-cp-text">not</strong> use your data for advertising or marketing purposes
            beyond essential service communications.
          </p>
          <p className="text-cp-muted mt-3">
            ConvergePanel does <strong className="text-cp-text">not</strong> use the content you submit, or the
            results, to train or fine-tune AI models. This is our own policy. It does not describe the AI providers;
            see section 6 for how they handle content.
          </p>
        </section>

        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">4. Chrome Extension — ConvergePanel Verify</h2>
          <p className="text-cp-muted mb-3">
            The ConvergePanel Verify browser extension lets you highlight text on any webpage,
            right-click, and open it in ConvergePanel for multi-model verification.
          </p>
          <ul className="list-disc list-inside text-cp-muted space-y-1 mb-3">
            <li>
              <strong className="text-cp-text">Selected text:</strong> In the version 1.0.0 source code prepared in June
              2026 for Chrome Web Store submission, when you use the right-click action, the highlighted text is placed
              in the web address of a new convergepanel.com tab as a URL parameter (&quot;?text=&quot;). The
              popup&apos;s verify button reopens the stored copy described under &quot;Local storage&quot; in the same
              way. In both cases the text reaches our servers as part of that address and may be saved in your browser
              history. Our analytics and error monitoring remove it from the address before they record the
              page. Whether our hosting provider&apos;s request logs keep it, and for how long, is not yet verified.
              Later source code, still labelled version 1.0.0, places the selected text in the URL fragment rather than
              the query parameter. We have not verified whether that version was distributed through the Chrome Web
              Store. The extension does not send the text anywhere else.
            </li>
            <li>
              <strong className="text-cp-text">What the extension reads:</strong> The extension reads the text you
              have highlighted only when you choose its right-click action, and its popup reads only the copy stored by
              that action. It does not record the pages you visit and does not read or send any other page content.
              One June 2026 build of version 1.0.0 also declared a script to load on every page; that script contains
              no instructions and does not read or send anything. A later build of the same version removed it.
            </li>
            <li>
              <strong className="text-cp-text">Local storage:</strong> When you use the right-click action, the
              extension stores that text and a timestamp in <code>chrome.storage.local</code> so that its popup can
              show and reopen it. Only your most recent right-click submission is kept. That copy remains in your
              browser until you next use the right-click action or remove the extension. Highlighting other text, using
              the popup, closing the browser, clearing your browsing history or signing out of ConvergePanel does not
              clear it. The stored copy leaves your browser only when you open it in ConvergePanel as described above.
            </li>
          </ul>
          <p className="text-cp-muted">
            Once the verification tab opens, your use of the ConvergePanel web application is governed
            by the rest of this Privacy Policy.
          </p>
        </section>

        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">5. Video Data</h2>
          <p className="text-cp-muted mb-3">
            When you use video verification, your video file is processed in your browser. ConvergePanel
            does not upload, store, or retain your complete video files on our servers. Only extracted
            frame images, the file name you selected, the video&apos;s technical details and any frame-extraction
            warnings from your browser (for example, that a frame could not be read) are transmitted to our
            servers for the duration of the analysis request. The frames and the technical details are sent to
            OpenAI, Anthropic and Google for every video, whichever models you select, for analysis and are subject to
            their respective privacy policies. The technical details always include the duration, resolution, codec,
            frame rate, file size, format and whether the video has audio, and, when the file contains them, its
            creation date, encoding software and camera or device model, together with our automated observations
            about these details. The file name, the extraction warnings, the video file itself and its audio are not
            sent to these providers.
            After analysis is complete, frame data is discarded. We store the analysis results, the file name you selected, the video
            metadata your browser provides, any frame-extraction warnings, each AI model&apos;s verdict and findings, and your account email
            with the result. We do not store your video file or the extracted frames.
          </p>
          <p className="text-cp-muted">
            We do not share, sell, or use your video content or verification results for any purpose
            other than providing the verification service you requested.
          </p>
        </section>

        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">6. Third-Party Services</h2>
          <p className="text-cp-muted mb-3">ConvergePanel uses the following third-party services:</p>
          <ul className="list-disc list-inside text-cp-muted space-y-2">
            <li>
              <strong className="text-cp-text">Firebase (Google):</strong> Authentication and database.{" "}
              <a href="https://firebase.google.com/support/privacy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">
                Firebase Privacy Policy
              </a>
            </li>
            <li>
              <strong className="text-cp-text">Stripe:</strong> Payment processing.{" "}
              <a href="https://stripe.com/privacy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">
                Stripe Privacy Policy
              </a>
            </li>
            <li>
              <strong className="text-cp-text">AI Model Providers:</strong> Your questions, and any context you
              add, are sent to the AI providers you select: OpenAI, Anthropic, Google (Gemini), X.AI and
              Perplexity. Deep Research can also send your question, any context you add and the models&apos; answers to
              providers you did not select, depending on how the run is processed. For the combined report on a
              standard run, your question, your context and the selected models&apos; answers are sent to OpenAI, with
              Anthropic used if that fails. For accounts using our structured result formats,
              your question is first sent to Google (Gemini) to classify it, before the processing path is chosen (a
              question classified very recently may reuse that earlier result); your context is not included in this
              step. If the question fits a structured format, the run uses it, and your question and the models&apos;
              answers may also be sent to Google (Gemini) to compare and summarise them. If Google (Gemini) cannot
              classify the question, we use our general structured format and the run continues the same way. If the
              question does not fit any format we offer, the run stops after classification and your question is not
              sent to any other AI provider. Only if this planning step itself fails unexpectedly does the run continue
              as a standard run, including the combined report described above. Our software also supports sending your question and context to
              DeepSeek as a backup when a selected provider fails, but only if that backup is configured; it is not
              configured in our service today. We send this content through our business API accounts. How each provider processes and
              retains it, and whether it may be used for training, is governed by that provider&apos;s terms and our
              account settings with that provider. For Google (Gemini), we use the paid service, under which Google
              states that it does not use prompts to improve its products. For X.AI, our account is not enrolled in
              data sharing and zero data retention is not enabled for it; X.AI&apos;s published terms state that it keeps
              API requests and responses for 30 days.
              These providers may log and retain requests under their own policies:
              <ul className="list-disc list-inside ml-6 mt-2 space-y-1">
                <li><a href="https://openai.com/policies/privacy-policy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">OpenAI Privacy Policy</a></li>
                <li><a href="https://www.anthropic.com/legal/privacy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">Anthropic Privacy Policy</a></li>
                <li><a href="https://policies.google.com/privacy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">Google Privacy Policy</a></li>
                <li><a href="https://x.ai/legal/privacy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">X.AI Privacy Policy</a></li>
                <li><a href="https://www.perplexity.ai/privacy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">Perplexity Privacy Policy</a></li>
              </ul>
            </li>
            <li>
              <strong className="text-cp-text">Vercel:</strong> Hosting. Vercel processes your requests to run the
              service.{" "}
              <a href="https://vercel.com/legal/privacy-policy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">
                Vercel Privacy Policy
              </a>
            </li>
            <li>
              <strong className="text-cp-text">Sentry:</strong> Error and performance monitoring. Sentry receives error
              reports, a sample of performance data, and browser session recordings of about 5% of sessions plus every
              session in which an error occurs. Recordings mask all on-screen text and inputs and do not include network
              request or response contents, and error reports have request contents removed. We do not send your account
              identity to Sentry.{" "}
              <a href="https://sentry.io/privacy/" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">
                Sentry Privacy Policy
              </a>
            </li>
            <li>
              <strong className="text-cp-text">PostHog:</strong> Product analytics. PostHog receives your account ID, your
              IP address and browser information, the pages you visit and which features you use, browser error reports,
              subscription and plan events, your onboarding answers (role, intended use, expected usage and, if given, how
              you heard about us) as properties of an onboarding event, and the category of a research question, but not
              the text of your questions or claims. Page text is masked and session recording
              is off.{" "}
              <a href="https://posthog.com/privacy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">
                PostHog Privacy Policy
              </a>
            </li>
            <li>
              <strong className="text-cp-text">Email:</strong> Firebase (Google) sends verification and password-reset
              emails; Resend sends workspace invitation emails, including the invitee&apos;s address, the workspace
              name and the inviter&apos;s name; Microsoft 365
              handles email you send to support.{" "}
              <a href="https://resend.com/legal/privacy-policy" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">
                Resend Privacy Policy
              </a>
              {" · "}
              <a href="https://privacy.microsoft.com/privacystatement" target="_blank" rel="noopener noreferrer" className="text-sky-600 hover:underline">
                Microsoft Privacy Statement
              </a>
            </li>
          </ul>
        </section>

        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">7. Data Security</h2>
          <p className="text-cp-muted mb-3">We implement industry-standard security measures:</p>
          <ul className="list-disc list-inside text-cp-muted space-y-1 mb-3">
            <li>HTTPS encryption for all data in transit</li>
            <li>Firebase security rules to prevent unauthorized access</li>
            <li>Secure authentication via Firebase Auth</li>
            <li>Regular security updates and monitoring</li>
          </ul>
          <p className="text-cp-muted">
            No system is 100% secure. We cannot guarantee absolute security of your data.
          </p>
        </section>

        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">8. Your Rights</h2>
          <p className="text-cp-muted mb-3">You have the right to:</p>
          <ul className="list-disc list-inside text-cp-muted space-y-1 mb-3">
            <li>Access your account data</li>
            <li>Ask us to delete your account, or specific content you have stored</li>
            <li>Request a copy of your data</li>
            <li>Opt out of non-essential communications</li>
          </ul>
          <p className="text-cp-muted mb-3">
            Deleting an account removes your sign-in and your account profile. It does not automatically delete the
            other content, history and records linked to your account, whether held by ConvergePanel or by the service
            providers in section 6. In ConvergePanel&apos;s systems these include, for example, your research runs,
            claim verifications, video verifications and failure records, personal and team workspaces, projects,
            memberships, invitations and workspace activity records, review and governance records, audit entries and
            deletion records. Service providers keep their own copies, for example the customer and payment records held
            by Stripe and the data described in section 6. Ask us to delete these as well: some, such as research runs,
            have a separate deletion process, and we will tell you what can be removed and what remains.
          </p>
          <p className="text-cp-muted mb-3">
            Audit entries kept for governance and security have no automatic expiry date and are not removed by account
            deletion. Different audit and activity records keep different information, and not every entry holds every
            item. Today they can include the first 200 characters of a question or claim you submitted, email
            addresses and account identifiers, your full research question (in team workspace entries), review comments and conditions and policy comments in full, video file names and video details, and project names. When our staff change your
            account, plan or subscription, the record also keeps before-and-after snapshots of your plan, billing and
            subscription details, including Stripe customer and subscription identifiers, and the staff
            member&apos;s free-text note. Staff notes are written by our staff, not by you, but are kept in the same
            way as the rest of the record.
          </p>
          <p className="text-cp-muted mb-3">
            Deleted data can also remain in our database backups and point-in-time recovery
            copies for up to 7 days after deletion. That 7-day period applies only to those backup copies, not to the
            records above or to copies held by AI providers.
          </p>
          <p className="text-cp-muted">
            To exercise these rights, contact us at{" "}
            <a href="mailto:support@convergepanel.com" className="text-sky-600 hover:underline">
              support@convergepanel.com
            </a>.
          </p>
        </section>

        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">9. Changes to This Policy</h2>
          <p className="text-cp-muted">
            We may update this Privacy Policy at any time. We will notify you of significant changes
            via email or a notice on the service. The &quot;Last updated&quot; date at the top of this page
            reflects the most recent revision.
          </p>
        </section>

        <section>
          <h2 className="text-xl font-semibold text-cp-text mb-3">10. Contact</h2>
          <p className="text-cp-muted">
            Questions about this Privacy Policy? Contact us at{" "}
            <a href="mailto:support@convergepanel.com" className="text-sky-600 hover:underline">
              support@convergepanel.com
            </a>.
          </p>
        </section>
      </div>

      <div className="mt-12 pt-6 border-t border-cp-border">
        <Link href="/" className="text-sm text-sky-600 hover:underline font-medium">
          ← Back to ConvergePanel
        </Link>
      </div>
    </main>
  );
}
