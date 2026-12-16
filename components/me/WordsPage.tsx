"use client";
import { useState, type ReactNode } from "react";
import { Icon } from "./ui";
import { useT } from "@/lib/i18n";
import { clearLearned, loadLearned, removeWord, saveLearned, score, type LearnedStore } from "@/lib/learned";
import { MAX_WORDS, TOPICS, type Profile } from "@/lib/profile";

/**
 * A list that stays folded away until opened: one row with its name and how many are in it, and a
 * chevron. Opened, it shows them as chips; past a dozen, a search box above them finds one quickly.
 */
function Fold({ title, count, children, search, onSearch, className = "" }: { title: string; count: number; children: ReactNode; search: string; onSearch: (s: string) => void; className?: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className={`fold ${className} ${open ? "open" : ""}`}>
      <button type="button" className="fold-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="fold-title">{title}</span>
        <span className="fold-count">{count}</span>
        <Icon name="right" className="fold-chev" />
      </button>
      {open && (
        <div className="fold-body">
          {count > 12 && (
            <input className="fold-search" type="search" value={search} onChange={(e) => onSearch(e.target.value)} placeholder={t("foldSearch")} aria-label={`${t("foldSearch")}: ${title}`} />
          )}
          {children}
        </div>
      )}
    </div>
  );
}

const matches = (w: string, q: string) => !q.trim() || w.toLocaleLowerCase().includes(q.trim().toLocaleLowerCase());

/**
 * "Learned from your conversations" (lib/learned.ts): names and unusual words this phone picked up,
 * most used first, each removable; Clear forgets them all. Nothing shows until there are some.
 */
function LearnedWords({ store, onChange, onClear }: { store: LearnedStore; onChange: (s: LearnedStore) => void; onClear: () => void }) {
  const t = useT();
  const now = Date.now();
  const langs = Object.keys(store.langs);
  const all = Object.entries(store.langs)
    .flatMap(([lang, list]) => list.map((x) => ({ lang, w: x.w, s: score(x, now) })))
    .sort((a, b) => b.s - a.s);
  const [q, setQ] = useState("");
  if (!all.length) return null;
  const shown = all.filter((x) => matches(x.w, q));
  return (
    <Fold className="learned" title={t("learnedTitle")} count={all.length} search={q} onSearch={setQ}>
      <p className="muted small">{t("learnedHint")}</p>
      <ul className="chips">
        {shown.map((x) => (
          <li key={`${x.lang}:${x.w}`} className="chip" lang={x.lang}>
            {x.w}
            {langs.length > 1 && <small className="chip-lang">{x.lang}</small>}
            <button aria-label={`${t("remove")} ${x.w}`} onClick={() => onChange(removeWord(store, x.lang, x.w))}>
              ×
            </button>
          </li>
        ))}
      </ul>
      <button className="btn small" onClick={onClear}>
        {t("learnedClear")}
      </button>
    </Fold>
  );
}

/**
 * Me > Names, words and topics: the names and words you say a lot (captions spell them right),
 * what the phone learned from your conversations, and what you usually talk about.
 */
export function WordsPage({ p, update, learned, onLearned }: { p: Profile; update: (p: Profile) => void; learned: LearnedStore | null; onLearned: (s: LearnedStore) => void }) {
  const t = useT();
  const [word, setWord] = useState("");
  const [q, setQ] = useState("");
  const addWord = () => {
    const w = word.trim().slice(0, 40);
    if (!w || p.words.includes(w) || p.words.length >= MAX_WORDS) return setWord("");
    update({ ...p, words: [...p.words, w] });
    setWord("");
  };
  return (
    <>
      <section className="pcard">
        <h2>{t("wordsTitle")}</h2>
        <p className="muted small">{t("wordsHint")}</p>
        <div className="add-row">
          <input
            value={word}
            onChange={(e) => setWord(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && addWord()}
            placeholder={t("wordsPlaceholder")}
            maxLength={40}
            enterKeyHint="done"
            aria-label={t("wordsTitle")}
          />
          <button className="btn small primary" onClick={addWord} disabled={!word.trim()}>
            {t("add")}
          </button>
        </div>
        {p.words.length > 0 && (
          <Fold title={t("wordsMine")} count={p.words.length} search={q} onSearch={setQ}>
          <ul className="chips">
            {p.words.filter((w) => matches(w, q)).map((w) => (
              <li key={w} className="chip">
                {w}
                <button aria-label={`${t("remove")} ${w}`} onClick={() => update({ ...p, words: p.words.filter((x) => x !== w) })}>
                  ×
                </button>
              </li>
            ))}
          </ul>
          </Fold>
        )}
        {learned && (
          <LearnedWords
            store={learned}
            onChange={(next) => (onLearned(next), saveLearned(next))}
            onClear={() => (clearLearned(), onLearned(loadLearned()))}
          />
        )}
      </section>

      <section className="pcard">
        <h2>{t("topicsTitle")}</h2>
        <p className="muted small">{t("topicsHint")}</p>
        <div className="topics">
          {TOPICS.map((tp) => {
            const on = p.topics.includes(tp);
            return (
              <button
                key={tp}
                role="switch"
                aria-checked={on}
                className={`topic ${on ? "on" : ""}`}
                onClick={() => update({ ...p, topics: on ? p.topics.filter((x) => x !== tp) : [...p.topics, tp] })}
              >
                {t(`topic_${tp}`)}
              </button>
            );
          })}
        </div>
      </section>
    </>
  );
}
