import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Lines } from '../script/lines.js';
import type { Language } from '../script/daily-script.js';
import { SarvamService } from './sarvam.service.js';

/**
 * Pre-renders every fixed line Sakshi says (questions, repairs, closings),
 * so a live reply that uses one plays immediately instead of waiting
 * ~1.2 s for synthesis. Lines with variables (place names, times) are
 * rendered on demand and then cached.
 */
@Injectable()
export class VoicePrewarmService implements OnApplicationBootstrap {
  private readonly logger = new Logger(VoicePrewarmService.name);
  private readonly enabled: boolean;
  private readonly pilotCity: string | null;

  constructor(
    config: ConfigService,
    private readonly tts: SarvamService,
  ) {
    this.enabled = config.get<string>('TTS_PREWARM', 'true') === 'true';
    this.pilotCity = config.get<string>('PILOT_CITY') || null;
  }

  static fixedLines(pilotCity: string | null): Array<{ text: string; language: Language }> {
    const out: Array<{ text: string; language: Language }> = [];
    for (const l of ['hinglish', 'english'] as const) {
      const texts = [
        Lines.open(l), Lines.askLocation(l, pilotCity), Lines.askLocationAgain(l), Lines.locationChoices(l),
        Lines.locationLastTry(l), Lines.askLeaving(l), Lines.leavingRephrase(l), Lines.leavingChoices(l),
        Lines.leavingLastTry(l), Lines.askLeavingAgain(l), Lines.proposeDays(l), Lines.daysRephrase(l),
        Lines.daysChoices(l), Lines.askWhichCallTime(l), Lines.callTimeChoices(l), Lines.noConsentClose(l),
        Lines.silencePrompt(l), Lines.silenceClose(l), Lines.couldNotUnderstandClose(l), Lines.stopped(l),
        Lines.paused(l), Lines.whoIsThis(l), Lines.wrongPerson(l), Lines.outOfScope(l), Lines.askNewPlace(l),
        Lines.feedbackWet(l), Lines.feedbackDry(l), Lines.greetingActive(l), Lines.anythingElse(l), Lines.okBye(l),
        Lines.greetingResume(l), Lines.sayAgain(l),
        l === 'hinglish' ? 'शुभ यात्रा!' : 'Have a safe ride!',
        l === 'hinglish' ? 'Hi, मैं साक्षी बोल रही हूँ।' : "Hi, it's Sakshi.",
        'Hi.',
      ];
      for (const text of texts) out.push({ text, language: l });
    }
    return out;
  }

  onApplicationBootstrap() {
    if (!this.enabled) return;
    const lines = VoicePrewarmService.fixedLines(this.pilotCity);
    const started = Date.now();
    // Background: never delays startup.
    void this.tts.prewarm(lines).then((ok) =>
      this.logger.log(`Pre-rendered ${ok}/${lines.length} fixed voice lines in ${Date.now() - started} ms`),
    );
  }
}
