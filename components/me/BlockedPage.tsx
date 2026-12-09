"use client";
import { unblockPerson, type Blocked } from "@/lib/blocks";
import { useT } from "@/lib/i18n";

/**
 * Me > Blocked people: everyone you've blocked, each with Unblock. Its row on the list only shows
 * while there is somebody; unblocking the last one leaves a line saying so.
 */
export function BlockedPage({ list, onChange }: { list: Blocked[]; onChange: () => void }) {
  const t = useT();
  if (!list.length) return <p className="me-empty">{t("meBlockedNone")}</p>;
  return (
    <ul className="me-group plain me-blocked">
      {list.map((b) => (
        <li key={b.name} className="me-row">
          <span className="me-lbl">
            <bdi>{b.name}</bdi>
          </span>
          <button
            type="button"
            className="btn small"
            aria-label={`${t("unblock")} ${b.name}`}
            onClick={async () => {
              await unblockPerson(b.name);
              onChange();
            }}
          >
            {t("unblock")}
          </button>
        </li>
      ))}
    </ul>
  );
}
