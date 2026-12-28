import { AgentBusyError } from '../core/errors.ts';

/** A turn that has come up. Nobody else is let in until `free` says when that may happen. */
export interface Place {
  /**
   * To be called exactly once. `site` settles when the model is free for the next question,
   * `home` when nothing will write to this agent's home any more.
   */
  free(site: Promise<unknown>, home: Promise<unknown>): void;
}

export interface AgentLine {
  /**
   * Takes a turn for this agent and resolves when it has come up. Rejects with AgentBusyError at
   * once when the site, this user or this agent has too many turns already, and after `waitMs` when the turn
   * has not come up by then.
   *
   * `first` is asked when nothing but the site's line is ahead of the turn any more: what still has
   * to be done with this agent's home, or null when that is nothing. The turn joins the site's line
   * once it is done, so other agents are answered meanwhile. When it rejects or throws, so does the turn.
   */
  enter(agent: string, user: string, waitMs: number, first?: () => Promise<void> | null): Promise<Place>;
  /** Lets no turn of this agent come up until `until` settles. */
  hold(agent: string, until: Promise<unknown>): void;
  /** Turns away everyone who waits, and everyone who comes later, with this error. */
  close(reason: () => Error): void;
  /** Resolves when no turn is left: none waiting, none being answered, none cleaning up. */
  idle(): Promise<void>;
}

interface Turn {
  agent: string;
  user: string;
  /** See `enter`. Null once it was asked. */
  first: (() => Promise<void> | null) | null;
  over: Promise<void>;
  /** Marks the turn as over, and lets the next one in. */
  end(): void;
  start(place: Place): void;
  refuse(error: Error): void;
}

/**
 * The line that every question to an agent waits in. It keeps two rules:
 *
 *  - One question at a time on the whole site, whichever agent it is for: every agent is served
 *    by the same model, so a second question beside the first only slows both.
 *  - One turn at a time per agent, so an agent's home has a single writer. This lasts longer
 *    than the first rule: the clean-up after an answer still writes to the home, and so does what
 *    has to be made up for before the next one. Neither is a reason to keep other agents waiting.
 *
 * Each agent's questions come up in the order they were asked, and each agent has at most one
 * question at a time in the site's line, so many questions to one agent do not hold up the
 * others. A turn counts against the limits until its clean-up is done.
 */
export function createAgentLine(limits: { agent: number; user: number; site: number }): AgentLine {
  const turns = new Set<Turn>();
  /** Turns behind another turn of the same agent, or whose agent is held, as they came. */
  const waiting: Turn[] = [];
  /** The site's line: turns that only wait for the site to be free, at most one per agent. */
  const ready: Turn[] = [];
  /** Agents whose home has a writer, with how many things hold it. */
  const held = new Map<string, number>();
  let siteBusy = false;
  let closed: (() => Error) | null = null;

  function hold(agent: string, until: Promise<unknown>): void {
    held.set(agent, (held.get(agent) ?? 0) + 1);
    const release = () => {
      const left = (held.get(agent) ?? 1) - 1;
      if (left > 0) held.set(agent, left);
      else held.delete(agent);
      advance(agent);
    };
    until.then(release, release);
  }

  /**
   * What `first` has to do. It is asked wherever a turn comes up, most often after somebody else's, so
   * an error thrown right there (the site's database cannot be read) must end this turn like one that comes
   * later: thrown on, it would reach whoever is behind the turn before, or nobody, which ends the process.
   */
  function begun(first: Turn['first']): Promise<void> | null {
    try {
      return first?.() ?? null;
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Puts this agent's next question in the site's line, when the agent is free and has none there, and what has to come first is done. */
  function advance(agent: string): void {
    if (held.has(agent) || ready.some((t) => t.agent === agent)) return;
    const turn = waiting.find((t) => t.agent === agent);
    if (!turn) return;
    const { first } = turn;
    turn.first = null;
    const work = begun(first);
    if (work !== null) {
      hold(
        agent,
        work.catch((error: Error) => {
          // It may have been turned away meanwhile: waited too long, or the site is stopping.
          if (!waiting.includes(turn)) return;
          waiting.splice(waiting.indexOf(turn), 1);
          turn.refuse(error);
        }),
      );
      return;
    }
    waiting.splice(waiting.indexOf(turn), 1);
    ready.push(turn);
    next();
  }

  function next(): void {
    if (siteBusy) return;
    const turn = ready.shift();
    if (!turn) return;
    siteBusy = true;
    hold(turn.agent, turn.over);
    turn.start({
      free(site, home) {
        const siteFree = () => {
          siteBusy = false;
          next();
        };
        site.then(siteFree, siteFree);
        home.then(turn.end, turn.end);
      },
    });
  }

  function enter(agent: string, user: string, waitMs: number, first: (() => Promise<void> | null) | null = null): Promise<Place> {
    if (closed) return Promise.reject(closed());
    if (turns.size >= limits.site) return Promise.reject(new AgentBusyError('Too many questions are waiting on this site'));
    if ([...turns].filter((t) => t.user === user).length >= limits.user) return Promise.reject(new AgentBusyError('This user has too many questions waiting'));
    if ([...turns].filter((t) => t.agent === agent).length >= limits.agent) return Promise.reject(new AgentBusyError('This agent has too many questions waiting'));
    return new Promise<Place>((resolve, reject) => {
      let markOver: () => void = () => undefined;
      const over = new Promise<void>((done) => (markOver = done));
      const timer = setTimeout(() => {
        for (const queue of [waiting, ready]) if (queue.includes(turn)) queue.splice(queue.indexOf(turn), 1);
        turn.refuse(new AgentBusyError('The question waited too long for its turn'));
        advance(agent);
      }, waitMs);
      const turn: Turn = {
        agent,
        user,
        first,
        over,
        end() {
          turns.delete(turn);
          markOver();
        },
        start(place) {
          clearTimeout(timer);
          resolve(place);
        },
        refuse(error) {
          clearTimeout(timer);
          turn.end();
          reject(error);
        },
      };
      turns.add(turn);
      waiting.push(turn);
      advance(agent);
    });
  }

  return {
    enter,
    hold,
    close(reason) {
      closed = reason;
      for (const turn of [...ready.splice(0), ...waiting.splice(0)]) turn.refuse(reason());
    },
    async idle() {
      while (turns.size > 0) await Promise.all([...turns].map((t) => t.over));
    },
  };
}
