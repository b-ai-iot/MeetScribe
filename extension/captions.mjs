// MeetScribe - ES Module export wrapper for captions detector
import './captions.js';

export const {
  hasCaptionContent,
  findCaptionContainer,
  rankCaptionCandidates,
  isExclusionElement,
  isElementVisible,
  highlightCaptionRegion,
  reacquireCaptionContainer
} = globalThis.__meetScribeCaptions;
