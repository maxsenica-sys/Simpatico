"use client";
import { useRef } from "react";
import { useT } from "@/lib/i18n";
import { photoFromFile, savePhoto } from "@/lib/photo";
import type { Profile } from "@/lib/profile";
import { Avatar } from "../Avatar";
import { Hint, Icon } from "./ui";

/**
 * Me > (your name): the photo (tap it to add or change it; Remove), your name, gender and where
 * you're from. Everything saves as it changes.
 */
export function AboutPage({
  p,
  update,
  photo,
  onPhoto,
  countryList,
  fallback,
}: {
  p: Profile;
  update: (p: Profile) => void;
  photo: string | null;
  onPhoto: (url: string | null) => void;
  countryList: { code: string; name: string }[];
  fallback: React.ReactNode;
}) {
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <div className="me-photo">
        {/* The picture itself is a big target for a finger; for the keyboard and screen readers the
            words beside it are the one button that does the same. */}
        <button type="button" className="photo-pick" onClick={() => fileRef.current?.click()} tabIndex={-1} aria-hidden="true">
          <Avatar className="avatar me-photo-av" photo={photo} fallback={fallback} />
          <span className="photo-badge" aria-hidden="true">
            <Icon name="camera" />
          </span>
        </button>
        <input
          ref={fileRef}
          className="visually-hidden"
          type="file"
          accept="image/*"
          tabIndex={-1}
          aria-hidden="true"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            try {
              const url = await photoFromFile(f);
              savePhoto(url);
              onPhoto(url);
            } catch {}
          }}
        />
        <div className="me-photo-acts">
          <button type="button" className="me-link" onClick={() => fileRef.current?.click()}>
            {photo ? t("changePhoto") : t("addPhoto")}
          </button>
          {photo && (
            <button
              type="button"
              className="me-link quiet"
              onClick={() => {
                savePhoto(null);
                onPhoto(null);
              }}
            >
              {t("removePhoto")}
            </button>
          )}
        </div>
      </div>

      <section className="pcard me-fields">
        <label className="field">
          <span>{t("yourName")}</span>
          <input value={p.name} onChange={(e) => update({ ...p, name: e.target.value })} maxLength={40} autoComplete="given-name" />
        </label>
        <label className="field">
          <span>{t("gender")}</span>
          <select className="gender-select" value={p.gender ?? ""} onChange={(e) => update({ ...p, gender: (e.target.value || null) as Profile["gender"] })} aria-describedby="me-gender-hint">
            <option value="" disabled>
              {t("genderPick")}
            </option>
            <option value="m">{t("genderMale")}</option>
            <option value="f">{t("genderFemale")}</option>
            <option value="x">{t("genderNone")}</option>
          </select>
        </label>
        <Hint id="me-gender-hint">{t("genderHint")}</Hint>
        <label className="field">
          <span>{t("fromLabel")}</span>
          <select className="gender-select" value={p.from ?? ""} onChange={(e) => update({ ...p, from: e.target.value || null })} aria-describedby="me-from-hint">
            <option value="">{t("fromNone")}</option>
            {countryList.map((c) => (
              <option key={c.code} value={c.code}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <Hint id="me-from-hint">{t("fromHint")}</Hint>
      </section>
    </>
  );
}
