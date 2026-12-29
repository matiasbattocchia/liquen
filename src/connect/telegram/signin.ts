/**
 * connect/telegram/signin.ts — Telegram's sign-in as main holds it (connect/signin.ts): a
 * page (connect/page.ts).
 *
 * The page asks for the phone number, filled from the row when it holds one. Telegram
 * sends the account a code, and the page asks for it, then for the two-step password when
 * the account has one. A wrong code or password asks again; any other failure asks for
 * the number again, the ticket left open. The pairing is followed here, in main
 * (`bridge/pairing.ts`), and what the page waits on is held in memory: a restart begins the
 * page again, and the number given again goes on with the pairing the bridge holds for it.
 */

import { digits, type FlowCtx, type Gate, SIGN_IN_MS, type SignInFlow } from "../signin.ts";
import { endPage, type Form, formPage, pageHandler, pageStart, whose } from "../page.ts";
import type { Mode } from "../../store/connections.ts";
import type { TicketRow } from "../../store/credentials.ts";
import { follow, openPairing, settle, type Step } from "../bridge/pairing.ts";
import { type DoorOptions, doorway } from "../bridge/signin.ts";
import { SPEC } from "./config.ts";
import { KIND } from "./release.ts";

/** What the page shows next: a step the sign-in waits on, how it ended, or why it failed
 *  before anyone was judged. */
type Next = { wants: Step; wrong: boolean } | { over: Response } | { error: string };

/** One sign-in under way: what it waits on, and the page that answers next. */
interface Run {
  wants?: Step;
  give?: (answer: string) => void;
  next: PromiseWithResolvers<Next>;
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
}

/** How long a page waits on Telegram for its next step. */
const STEP_WAIT_MS = 60_000;

export function createTelegramSignIn(
  opts: DoorOptions & { stepWaitMs?: number } = {},
): SignInFlow {
  const { ready, door } = doorway(KIND, SPEC, opts);
  const runs = new Map<string, Run>();
  const stepWaitMs = opts.stepWaitMs ?? STEP_WAIT_MS;

  const end = (ticket: string, run: Run) => {
    clearTimeout(run.timer);
    if (runs.get(ticket) === run) runs.delete(ticket);
  };

  const form = (t: TicketRow): Form => {
    const wants = runs.get(t.ticket)?.wants;
    if (wants === "code") {
      return {
        title: "Connect Telegram",
        lines: [
          "Telegram sent the account a code, in the Telegram app or by SMS.",
          "Type it here and nowhere else: Telegram voids a code that is sent in a chat.",
        ],
        fields: [{
          name: "code",
          label: "Code",
          type: "text",
          autocomplete: "one-time-code",
          inputmode: "numeric",
        }],
        submit: "Sign in",
      };
    }
    if (wants === "password") {
      return {
        title: "Connect Telegram",
        lines: ["The account has a two-step verification password."],
        fields: [{
          name: "password",
          label: "Password",
          type: "password",
          autocomplete: "current-password",
        }],
        submit: "Sign in",
      };
    }
    const hint = typeof t.extra.hint === "string" ? t.extra.hint : undefined;
    return {
      title: "Connect Telegram",
      lines: [
        `This connects ${whose(t)} Telegram account.`,
        "Telegram sends the account a code once it has the number.",
      ],
      fields: [{
        name: "phone",
        label: "Phone number, with the country code",
        type: "tel",
        autocomplete: "tel",
        inputmode: "tel",
        ...(hint ? { value: hint } : {}),
      }],
      submit: "Send the code",
    };
  };

  /** Begin a sign-in for the number: the run, its first step still to come. */
  const begin = (t: TicketRow, phone: string, ctx: FlowCtx, gate: Gate): Run => {
    const run: Run = { next: Promise.withResolvers(), abort: new AbortController() };
    run.timer = setTimeout(() => run.abort.abort(), Math.max(0, t.deadline - Date.now()));
    runs.set(t.ticket, run);
    let waiting: PromiseWithResolvers<string> | undefined;
    run.abort.signal.addEventListener("abort", () => waiting?.reject(new Error("it lapsed")));
    const give = (wants: Step, wrong: boolean): Promise<string> => {
      const answer = waiting = Promise.withResolvers<string>();
      run.wants = wants;
      run.give = (s) => {
        run.give = undefined;
        answer.resolve(s);
      };
      run.next.resolve({ wants, wrong });
      return answer.promise;
    };

    const say = (next: Next) => {
      end(t.ticket, run);
      run.next.resolve(next);
    };
    (async (): Promise<Next> => {
      const at = await door(ctx, t.agentId);
      const opened = new Date().toISOString();
      const pairing = await openPairing(at, {
        ...(t.agentId ? { agent: t.agentId } : {}),
        mode: t.extra.mode as Mode | undefined,
        phone,
      });
      const { signal } = run.abort;
      const paired = await follow(at, pairing, { give }, { signal, pollMs: opts.pollMs });
      const done = await settle(at, paired, t, gate, opened);
      return {
        over: "refused" in done ? endPage("Not connected", done.refused, false, 403) : endPage(
          "Connected",
          `Telegram ${done.who} is connected. You can close this page.`,
          true,
        ),
      };
    })().then(say, (err) => say({ error: err instanceof Error ? err.message : String(err) }));
    return run;
  };

  /** The page for whatever the run says next, waited on a while. */
  const step = async (
    t: TicketRow,
    run: Run,
    again: (error: string) => Promise<Response>,
  ): Promise<Response> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = await Promise.race([
      run.next.promise,
      new Promise<null>((r) => timer = setTimeout(() => r(null), stepWaitMs)),
    ]);
    clearTimeout(timer);
    if (next === null) {
      return endPage(
        "Still waiting on Telegram",
        "Telegram has not answered yet. Reload this page in a moment.",
        false,
        504,
      );
    }
    if ("over" in next) return next.over;
    if ("error" in next) return await again(`Telegram said: ${next.error}. Try again.`);
    return formPage(form(t), next.wrong ? `That ${next.wants} was wrong: try again.` : undefined);
  };

  return {
    life: () => SIGN_IN_MS,

    async prepare(ask, ctx) {
      await ready(ctx);
      const row = (await ctx.log.agents()).find((a) => a.agentId === ask.agent);
      const hint = ask.phone ?? row?.phone;
      return hint ? { hint } : {};
    },

    link: {
      handler: pageHandler({
        form,
        async take(t, fields, ctx, gate, again) {
          const run = runs.get(t.ticket);
          if ("code" in fields || "password" in fields) {
            const answer = (fields.code ?? fields.password ?? "").trim();
            if (!run?.give) return await again("That step is over: give the number again.");
            if (!answer) return await again(`Type the ${run.wants} first.`);
            run.next = Promise.withResolvers();
            run.give(answer);
            return await step(t, run, again);
          }
          const phone = (fields.phone ?? "").trim();
          if (!digits(phone)) return await again("Type the account's phone number.");
          if (run) {
            run.abort.abort();
            end(t.ticket, run);
          }
          return await step(t, begin(t, phone, ctx, gate), again);
        },
      }),
      start: pageStart("telegram"),
    },
  };
}
