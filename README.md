# Sakshi AI

**Dress and pack for the weather on your ride.**

Sakshi is a voice assistant for people who ride a bike or scooter to work or college. It calls about 30 minutes before you leave and tells you what to wear and carry for the ride out and the ride home.

## Test it live now

1. **Call +91 95138 86363** from an Indian phone. Enter **`6304236554`** when Exotel asks for the demo PIN.
2. Say hello, then try **“Main Andheri East, Mumbai mein rehta hoon.”** Confirm your location when Sakshi reads it back.
3. Hear the local weather and try a leaving time such as **“Subah saade aath baje.”** Sakshi will read it back and ask which days and time work for you.

The live line runs the inbound setup call. Scheduled callbacks are disabled for this demo. Calls are logged for review, so sample details are fine.

## Why a call?

The rider makes one packing decision before leaving home, and it has to cover two rides. Guess dry and you may get soaked on the way back. Guess rain and you may carry a bulky raincoat all day. A weather app has the hourly data. A call delivers the decision while there is still time to grab the raincoat.

> Aaj raincoat rakhna mat bhulna. Subah 9 se 11 halki baarish ho sakti hai.

## How it works

| When | What Sakshi does |
| --- | --- |
| **First call · about 90 seconds** | Confirms your locality, shares the local weather, then asks when you leave and which days you commute. A clear yes sets up the schedule. |
| **On your chosen days · about 15 seconds** | Calls 30 minutes before you leave by default. Opens with what to wear or carry, then gives the reason and the weather window. Evening rain can change the advice even when the morning is dry. |
| **When plans change** | You can update your location or call time, pause calls, or say **“Call band karo”** to stop. Three consecutive missed calls pause the schedule. You can call back to resume with fresh consent. |

Sakshi speaks Hinglish by default and switches to English when the rider does. It skips the scheduled call if it cannot get a usable forecast.

## What the pilot measures

The first trial is designed for **30 bike and scooter commuters** with a regular morning routine. The main metric is **Day-7 pickup**, the share of the opted-in cohort who answer on Day 7 and stay on for over 15 seconds. A result below **40%** means we stop and diagnose. The operator console tracks onboarding, pickup, opt-outs, and rider feedback so we can see where people drop off.

## How the project is built

- **Phone and voice** Exotel streams call audio over WebSocket. Sarvam Realtime STT transcribes it, and Bulbul V4 Flash speaks the reply in Ishita’s voice.
- **Weather and advice** Mappls resolves the locality, with Open-Meteo as a fallback. Open-Meteo supplies the hourly forecast. TypeScript rules choose the advice from rain and temperature data. The language model handles flexible phrasing, and a verifier checks that the wording preserves the decision.
- **State and review** The NestJS API stores rider schedules, consent, and call logs in MongoDB. The React operator console includes a call simulator, a provider check, call review, and pilot metrics.

## Run locally with Docker

1. Copy [`.env.example`](.env.example) to `.env` and fill in the MongoDB, Sarvam, Exotel, and local API settings.
2. From the project root, run `docker compose up -d --build --wait`.
3. Open the operator console at `http://localhost:4173`. Use **Call simulator** to try the conversation or **Chain check** to test the speech and weather providers.

See the [API README](apps/api/README.md) for the Exotel flow, public HTTPS setup, and test commands.

Built by Varun Garg and Ashwin Hosadu.
