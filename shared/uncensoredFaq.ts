/**
 * Uncensored-tier FAQ — single source of truth.
 *
 * Rendered visibly on /uncensored (client/src/pages/Uncensored.tsx) AND emitted
 * as FAQPage JSON-LD on app/uncensored/page.tsx. Keep both driven from here so
 * the structured data Google sees always matches the on-page copy.
 */
export interface UncensoredFaqItem {
  q: string;
  a: string;
}

export const UNCENSORED_FAQ: UncensoredFaqItem[] = [
  {
    q: "Is the uncensored mode really unfiltered?",
    a: "Yes. Uncensored generations run on open-source models (Flux & Wan 2.1 Video) on our own GPUs with no content filter, so prompts the standard SFW models reject just work. It never routes through Cloudflare, OpenAI, Stability, or Grok, which prohibit this content. Illegal content (CSAM, real-person deepfakes) is still refused.",
  },
  {
    q: "Can I try it free?",
    a: "Yes. After a free sign-in (Google or GitHub — no card, no payment info), you get 3 watermarked uncensored previews. Confirm you're 18+, generate, then upgrade only if you like the output. Free previews are private and never enter the public gallery.",
  },
  {
    q: "How do I pay for a pass?",
    a: "Use DreamForgeX credits already in your balance or buy a standard credit pack with Visa, Mastercard, Apple Pay, or Google Pay. Your pass activates when you redeem the credits, and any credits left over stay in your balance.",
  },
  {
    q: "How does credit-pack checkout work?",
    a: "Choose a standard DreamForgeX credit pack using your card or wallet. When you return from checkout, the app redeems the credits required for the selected pass. Any remaining credits stay in your balance.",
  },
  {
    q: "Are my uncensored generations private?",
    a: "Yes. Anything you make in uncensored mode is kept private by default in your personal Vault — it can never enter the public gallery or be exposed on a public share link.",
  },
  {
    q: "What do the passes include?",
    a: "Every pass unlocks all 7 Uncensored Pro Studio tools. The Day Pass is 400 credits for 24 hours, the Week Pass is 1,200 credits for 7 days, and the 30-Day Pass is 2,000 credits for 30 days. Passes do not auto-renew.",
  },
  {
    q: "Is any illegal content allowed?",
    a: "No. All content is AI-generated and fictional, and external photo uploads are disabled so real individuals can never be depicted. No real people, no celebrities, no minors — ever. You are responsible for complying with the laws of your own jurisdiction.",
  },
];
