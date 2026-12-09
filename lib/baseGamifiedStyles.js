import {getZIndexByLayoutType} from '@claspo/document-connector/layouts/getZindex';

export const SPOTLIGHT_ANIMATION_DURATION_S = 1;
export function getBaseGamifiedStyles(layoutType) {
  const layoutZIndex = getZIndexByLayoutType(layoutType);
  return `
  :host(.cl-game-phase-idle) { 
    
  }
  
  :host(.cl-game-phase-ready-to-play) { 
    opacity: none;
    filter: none;
    z-index: ${layoutZIndex + 2} !important;
    animation: unlock ${SPOTLIGHT_ANIMATION_DURATION_S}s cubic-bezier(0.175, 0.885, 0.32, 1.275) both;
  }
  
  :host(.cl-game-phase-playing) { 
    opacity: none;
    filter: none;
    z-index: ${layoutZIndex + 2} !important;
    transform: scale(1.25);
  }
  
  :host(.cl-game-phase-completed) { 
    transform: scale(1.25);
    z-index: ${layoutZIndex + 2} !important;
    /*animation: lock ${SPOTLIGHT_ANIMATION_DURATION_S}s cubic-bezier(0.175, 0.885, 0.32, 1.275) both;*/
  }
  
  @keyframes unlock {
    0% { transform: scale(1); }
    100% { transform: scale(1.25); }
  }
  
  @keyframes lock {
    0% { transform: scale(1.25); }
    100% { transform: scale(1); }
  }
  
  @keyframes wiggle {
    0%, 100% { transform: rotate(0deg); }
    25% { transform: rotate(-3deg); }
    75% { transform: rotate(3deg); }
  }
`;
}

