# Persona — Terms of Use

By installing or using Persona you agree to these terms. Keep them short
and they stay short.

## 1. What you are getting

Persona is a set of tools (a TTS daemon, a CLI, and an optional pi-agent
extension) that drive the separately-licensed **Chatterbox** speech engine.
You are licensed the **Persona code and tooling** under the terms in `LICENSE`.
You are **not** being given a copy of the Chatterbox model weights by Persona;
you install Chatterbox yourself and hold that license directly.

**Optional memory component.** Persona includes an optional longterm memory
extension (installed only if you pass `--memory`). It stores agent-written
memories in a local SQLite database at `~/.pi/agent/memory/data/memory.db`
on your own machine. Nothing is transmitted, synced, or hosted. You may
inspect, export, or delete that database at any time; deleting it and its
WAL/SHM sidecar files is a complete reset.

## 2. Consent rule (the one that matters)

**You may only clone a voice that you own, or that you have the speaker's
written permission to use.**

A synthetic voice of a real person can cause real harm and, in some
jurisdictions, real legal liability. Persona does not verify consent — that
is entirely your responsibility. Cloning the voice of a person who did not
consent is a violation of these terms and may be a violation of law.

## 3. Chatterbox attribution & license

Persona depends on the Chatterbox text-to-speech engine, copyright Resemble
AI, Inc., released under the MIT License (as of this writing, the
`chatterbox-tts` package and the `ResembleAI/chatterbox-*` model cards are
tagged `license:mit`).

- You install it yourself: `pip install chatterbox-tts`.
- Your own MIT license to Chatterbox is separate from and independent of
  Persona.
- Persona does not redistribute the Chatterbox weights. If you are given a
  pre-downloaded model, obtain the attribution that ships with it.

If Resemble AI's licensing terms change, your Chatterbox use is governed by
those terms, not these.

## 4. Your responsibilities

- You are responsible for how you use the output you generate.
- You are responsible for complying with any laws that apply to synthetic
  speech in your jurisdiction (e.g., disclosure requirements, defrauding,
  impersonation).
- You must keep the voice reference sample private. It is biometric data.
- If you use the optional memory extension, you are responsible for what the
  agent stores there. Review it if it matters (`sqlite3` one-liner in the
  README) and delete it when you want a clean slate.

## 5. Disclaimer

Persona is provided "as is", without warranty of any kind, express or
implied, including but not limited to the warranties of merchantability,
fitness for a particular purpose, and non-infringement. In no event shall the
authors be liable for any claim, damages, or other liability, whether in an
action of contract, tort, or otherwise, arising from, out of, or in connection
with Persona or its use.

## 6. Limitation of liability

To the maximum extent permitted by law, the authors shall not be liable for
any indirect, incidental, special, consequential, or punitive damages, or any
loss of data, voice, or goodwill, even if advised of the possibility.
