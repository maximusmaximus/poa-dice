import { TERMS_EFFECTIVE, TERMS_VERSION } from "@/lib/site-terms";

function Section({
  id,
  title,
  children,
  release = false,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
  release?: boolean;
}) {
  return (
    <section id={id} className={release ? "terms-section terms-release" : "terms-section"}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function TermsDocument({
  onJumpToRelease,
}: {
  onJumpToRelease?: () => void;
}) {
  return (
    <article className="terms-doc">
      <header className="terms-doc-head">
        <p className="terms-kicker">🎲 POA Dice · Version {TERMS_VERSION}</p>
        <h1>⚖️ Terms of Use and Complete Release of Liability</h1>
        <p className="xero-terms" aria-hidden="true">
          <img className="xero-emoji" alt="" src="https://maximusmaximus.github.io/xeroemoji/svg/1f3b2.svg" width="28" height="28" />
          <img className="xero-emoji" alt="" src="https://maximusmaximus.github.io/xeroemoji/svg/2696.svg" width="28" height="28" />
          <img className="xero-emoji" alt="" src="https://maximusmaximus.github.io/xeroemoji/svg/1f4dc.svg" width="28" height="28" />
          <img className="xero-emoji" alt="" src="https://maximusmaximus.github.io/xeroemoji/svg/2728.svg" width="28" height="28" />
        </p>
        <p className="terms-effective">Effective {TERMS_EFFECTIVE}</p>
      </header>

      <div className="terms-callout">
        <p>
          This site is a <strong>governance-token utility only</strong>. Use this
          utility only. <strong>No monetary value is exchanged here.</strong>
        </p>
        <p>
          Use is allowed only if you agree to these terms, including the complete
          release of liability. If you do not agree, do not use the site.
        </p>
        {onJumpToRelease ? (
          <button type="button" className="terms-jump" onClick={onJumpToRelease}>
            Jump to the complete release
          </button>
        ) : null}
      </div>

      <Section id="agreement" title="1. Agreement">
        <p>
          These terms are the only conditions on which the POA Dice website (the
          “Site”) is offered. By selecting “I agree,” or by using the Site after
          these terms are presented, you enter a binding agreement and you sign
          it electronically. You represent that you have read these terms,
          understand them, and accept them freely.
        </p>
        <p>
          Permission to use the utility is the sole consideration for your
          agreement and your release. You are not paying money to accept, and
          you are not being paid money to accept.
        </p>
      </Section>

      <Section id="utility" title="2. What the Site is">
        <p>
          The Site is software for a governance-token utility: a dice slider, a
          provable-outcome check, in-protocol vault accounting, chat, and the
          command-line and agent helpers published for that same utility. It is
          not a casino, sportsbook, lottery, exchange, broker, money transmitter,
          bank, custodian, escrow agent, or payment service.
        </p>
        <p>
          The operators do not take deposits of money and do not pay money out.
          The operators are the people and entities who operate this Site,
          including its developers and contributors and any person the interface
          identifies in connection with development of the utility, together
          with their agents, predecessors, successors, and assigns. Those persons
          are the “Released Parties.”
        </p>
      </Section>

      <Section id="no-value" title="3. Governance token only. No monetary value is exchanged.">
        <p>
          “POA,” as used on this Site, means a governance token and nothing else.
          Units of POA that the interface shows, quotes, commits, reserves,
          stakes, or returns are accounting units inside this utility. They are
          not money, not a cash equivalent, and not a deposit. They are not
          being sold, bought, or redeemed on this Site.
        </p>
        <p>
          No monetary value is exchanged on or through this Site. The Site does
          not accept or send fiat currency, a cryptocurrency payment, credit, a
          gift card, goods, or services in exchange for POA or for any outcome.
          Nothing described as a wager, bet, stake, payout, profit, loss, fee,
          reserve, net asset value, or withdrawal is a transfer of money or of
          any thing of monetary value.
        </p>
        <p>
          You will not use the Site, any address it displays, or any memo or
          command it generates to pay anyone, to be paid, to settle a debt, or
          to move value.
        </p>
      </Section>

      <Section id="permitted-use" title="4. Use this utility only">
        <p>
          Your only permission is to use this utility for governance-token
          accounting, on the Site and through the helpers the Site itself
          publishes for that same utility. You may not use the Site for
          commerce, wages, prizes of value, fundraising, or any transfer of
          monetary value. You may not treat an outcome as a right to money.
        </p>
        <p>
          Any other use is outside these terms and is not allowed. Permission
          ends if you reject these terms, or if the operators withdraw the
          utility. The operators may change or stop the utility at any time.
        </p>
      </Section>

      <Section id="labels" title="5. Words on the screen are not money">
        <p>
          Labels in the interface are names for governance-token accounting
          inside this utility. “Wager,” “bet,” “roll,” “win,” “loss,” “payout,”
          “profit,” “bankroll,” “liquidity,” “stake,” “withdraw,” “fee,” and
          “reserve” do not mean money, do not describe a prize of value, and do
          not promise that anyone will pay you. A displayed number is not a
          balance of funds the operators owe you.
        </p>
      </Section>

      <Section id="no-offer" title="6. Not an offer, not an investment, not advice">
        <p>
          Nothing on the Site is an offer or sale of a security, commodity,
          derivative, or investment contract. Nothing is a solicitation to send
          value. Nothing is financial, legal, tax, or gambling advice. An
          outcome inside the utility can go up or down on the screen and still
          be worth no money. You have no expectation of profit.
        </p>
      </Section>

      <Section id="keys" title="7. Your keys and your actions">
        <p>
          If the Site generates or stores a key in your browser, that key stays
          with you. The operators are not your custodian and are not responsible
          for a lost, copied, stolen, or misused key. Signatures, chain memos,
          agent calls, and commands are your acts. You are responsible for what
          you sign and for any tool you connect.
        </p>
        <p>
          The Site may be wrong, delayed, offline, or compromised. Protocol
          software can disagree with what the screen shows. You do not receive
          money back, because no money was taken.
        </p>
      </Section>

      <Section id="complete-release" title="8. Complete release of liability" release>
        <p>
          To the fullest extent permitted by law, you irrevocably and forever
          release, waive, and discharge the Released Parties from any and all
          claims, demands, actions, causes of action, suits, debts, damages,
          losses, costs, expenses, and liabilities of every kind and nature.
          That includes claims whether known or unknown, suspected or
          unsuspected, fixed or contingent, and whether in contract, tort,
          statute, equity, or otherwise, that you have now or may have later,
          arising out of or relating in any way to:
        </p>
        <ul>
          <li>the Site and this utility;</li>
          <li>the POA governance token;</li>
          <li>
            any quote, roll, outcome, chat message, key, signature, memo,
            address, or transaction;
          </li>
          <li>
            any number the Site displays, including any so-called profit, loss,
            payout, fee, or reserve;
          </li>
          <li>
            any bug, delay, interruption, inaccuracy, data loss, or security
            failure;
          </li>
          <li>any agent, bot, wallet, ledger, or third-party tool; and</li>
          <li>
            any belief that the Site exchanges, holds, or owes monetary value.
          </li>
        </ul>
        <p>
          You give this release in exchange for being allowed to use the
          utility. It is a complete release of liability for a governance-token
          utility on which no monetary value is exchanged. You will not sue the
          Released Parties, and you will not demand money, a redemption, or any
          other remedy, on a released claim. Where the law lets you waive a
          remedy, you waive it, including injunction, rescission, and
          disgorgement, to the extent that waiver can lawfully be made.
        </p>
        <p>
          A claim that applicable law does not allow to be released in advance —
          and only that claim — is excluded. Every other claim stays released.
          Where a law limits a release for fraud, willful misconduct, or gross
          negligence, the release applies to the maximum remaining extent and
          still covers every other theory, including negligence, strict
          liability, and breach of contract.
        </p>
      </Section>

      <Section id="unknown-claims" title="9. Unknown claims">
        <p>
          You expressly waive California Civil Code section 1542, and any
          similar law of any jurisdiction. Section 1542 provides:
        </p>
        <blockquote>
          A general release does not extend to claims that the creditor or
          releasing party does not know or suspect to exist in his or her favor
          at the time of executing the release and that, if known by him or
          her, would have materially affected his or her settlement with the
          debtor or released party.
        </blockquote>
        <p>
          You understand that you may later discover facts or claims you do not
          know now. You release those claims anyway.
        </p>
      </Section>

      <Section id="warranties" title="10. No warranties">
        <p>
          The Site is provided “as is” and “as available.” The operators
          disclaim every warranty, express, implied, or statutory, including
          merchantability, fitness for a particular purpose, title,
          non-infringement, accuracy, quiet enjoyment, and any warranty that the
          utility will be uninterrupted, secure, error-free, or fit to account
          for a governance token. They do not warrant any outcome, any displayed
          figure, or that the utility has any value. Where a jurisdiction does
          not allow a disclaimer, the disclaimer applies to the fullest extent
          still allowed.
        </p>
      </Section>

      <Section id="liability-cap" title="11. Limit of liability">
        <p>
          To the fullest extent permitted by law, the Released Parties will not
          be liable for any indirect, incidental, special, consequential,
          exemplary, or punitive damages, or for any loss of profits, data,
          goodwill, opportunity, or alleged value, whether or not they were
          advised it was possible.
        </p>
        <p>
          Because no monetary value is exchanged here, the total aggregate
          liability of the Released Parties for every claim arising out of the
          Site will not exceed zero. If a court refuses a cap of zero, total
          aggregate liability is limited to ten U.S. dollars (USD $10). These
          limits are a basic part of the bargain. They apply to every theory of
          liability and they survive even if the release is found not to apply
          to a particular claim.
        </p>
      </Section>

      <Section id="indemnity" title="12. Indemnity">
        <p>
          You will defend, indemnify, and hold harmless the Released Parties
          from any third-party claim, loss, damage, and expense (including
          reasonable attorneys’ fees) arising out of your use of the Site, your
          keys, your content, your agents or bots, your breach of these terms,
          or your violation of law. The operators may control the defense of a
          covered claim. You will cooperate in that defense.
        </p>
      </Section>

      <Section id="eligibility" title="13. Who may use the Site">
        <p>
          You must be at least 18 years old and able to form a binding contract.
          You must not be barred by law from using this utility. You are
          responsible for deciding whether the law where you are restricts
          software of this kind, even when no monetary value is exchanged. If it
          does, you will not use the Site. The operators do not represent that
          the Site is lawful or available in every place.
        </p>
      </Section>

      <Section id="tools" title="14. Agents, bots, and other tools">
        <p>
          If you connect a model, bot, wallet, or other tool, you are
          responsible for what it does under your keys or in your name. The
          operators do not control third-party networks, ledgers, or clients. An
          address, memo, command, or endpoint on the Site is not an endorsement
          and is not a request that you send payment.
        </p>
      </Section>

      <Section id="changes" title="15. Changes">
        <p>
          The operators may update these terms by posting a new version on the
          Site. The version date is shown at the top. A new version does not
          ride on an older acceptance. The Site will ask you to accept the new
          terms before you continue. If you do not accept them, your only right
          is to stop. Using the utility after you accept a version is agreement
          to that version.
        </p>
      </Section>

      <Section id="disputes" title="16. Disputes">
        <p>
          These terms are governed by the laws of the State of California,
          without regard to conflict-of-law rules. Subject to the release, any
          dispute that is not released, and that a court allows to proceed, must
          be brought only in the state or federal courts located in California.
          You consent to personal jurisdiction and venue there.
        </p>
        <p>
          You and the operators each waive a jury trial to the extent the law
          allows. Any proceeding must be individual. You waive any right to
          participate in a class, collective, or representative action. A claim
          that survives the release must be filed within one year after it
          accrues, unless the law forbids that contractual limit, in which case
          the shortest limit the law allows applies.
        </p>
      </Section>

      <Section id="general" title="17. Other terms">
        <p>
          If a provision is held unenforceable, it will be narrowed to the
          minimum extent required to make it enforceable, or severed if it
          cannot be narrowed. The rest remains in effect, including the release,
          the waiver of unknown claims, the warranty disclaimer, the limit of
          liability, and the indemnity. A failure to enforce a provision is not
          a waiver.
        </p>
        <p>
          You may not assign these terms. The operators may assign them. These
          terms are the entire agreement about the Site and replace earlier
          statements about how the utility may be used. There are no third-party
          beneficiaries except the Released Parties. Headings are for
          convenience only.
        </p>
        <p>
          The release, the waiver of unknown claims, the warranty disclaimer,
          the limit of liability, the indemnity, and the dispute terms survive
          after you stop using the Site. The operators are not required to
          maintain a payment-support desk, because no monetary value is
          exchanged here. These published terms are the whole statement of the
          conditions of use.
        </p>
      </Section>
    </article>
  );
}
