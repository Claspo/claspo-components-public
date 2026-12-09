import PrizePoolEvents from "@claspo/renderer/prize-pool/PrizePoolEvents";
import FormControlEvents from "@claspo/renderer/form/FormControlEvents";
import FormGroupEvents from "@claspo/renderer/form/FormGroupEvents";
import WcElement from "@claspo/renderer/sdk/WcElement";
import {ContextEvents} from "@claspo/renderer/sdk/context/ContextEvents";
import { PreviewMode } from '@claspo/renderer/sdk/PreviewMode';
import { getBaseGamifiedStyles, SPOTLIGHT_ANIMATION_DURATION_S } from './baseGamifiedStyles';
import {LayoutType} from "@claspo/common/LayoutType";
import {InAppLayoutType} from "@claspo/common/InAppLayoutType";
import SysRouterEvent from "@claspo/renderer/RouterEvent";
import SysEventTypes from "@claspo/renderer/common/SysEventTypes";
import {WidgetToEditorEventType} from '@claspo/renderer/renderer/WidgetToEditorEventType';
import DefaultMediaQueryListener from "@claspo/renderer/renderer/style/DefaultMediaQueryListener";
import collectParentNodesUntil from "@claspo/common/element/collectParentNodesUntil";
import {PrizeCodeType} from "@claspo/common/PrizePool.interface";

const LAST_PROMOCODE_RECORD_KEY = 'lastPromoCode';

const GAME_SPOTLIGHT_WIDGET_CLASS = 'cl-game-spotlight-widget';
const GAME_SPOTLIGHT_WIDGET_SKIP_SCALE_CLASS = 'cl-game-spotlight-skip-scale';

// The spotlight fog is a ::after overlay on the widget container; the game host escapes it with
// z-index (baseGamifiedStyles), which only works while NO element between the host and the
// container establishes its own stacking context. Authored widget styles legitimately do
// (glassmorphism backdrop-filter, transforms, opacity...), so those properties are temporarily
// neutralized on the ancestor chain while the spotlight is active. position: fixed/sticky
// ancestors are deliberately left alone — changing position would break layout.
export function collectStackingContextOverrides(computed) {
  const noneProps = [
    'filter',
    'backdrop-filter',
    '-webkit-backdrop-filter',
    'transform',
    'translate',
    'rotate',
    'scale',
    'perspective',
    'clip-path',
    'mask-image',
    '-webkit-mask-image',
    'offset-path',
  ];
  const overrides = [];

  noneProps.forEach(prop => {
    const value = computed.getPropertyValue(prop);
    if (value && value !== 'none') {
      overrides.push([prop, 'none']);
    }
  });

  if (parseFloat(computed.getPropertyValue('opacity')) < 1) {
    overrides.push(['opacity', '1']);
  }

  const blendMode = computed.getPropertyValue('mix-blend-mode');
  if (blendMode && blendMode !== 'normal') {
    overrides.push(['mix-blend-mode', 'normal']);
  }

  if (computed.getPropertyValue('isolation') === 'isolate') {
    overrides.push(['isolation', 'auto']);
  }

  const willChange = computed.getPropertyValue('will-change');
  if (willChange && /transform|opacity|filter|perspective|z-index|mix-blend-mode|isolation|contents|clip-path|mask/.test(willChange)) {
    overrides.push(['will-change', 'auto']);
  }

  const contain = computed.getPropertyValue('contain');
  if (contain && contain.split(' ').some(token => ['layout', 'paint', 'strict', 'content'].includes(token))) {
    overrides.push(['contain', 'none']);
  }

  const contentVisibility = computed.getPropertyValue('content-visibility');
  if (contentVisibility && contentVisibility !== 'visible') {
    overrides.push(['content-visibility', 'visible']);
  }

  const containerType = computed.getPropertyValue('container-type');
  if (containerType && containerType !== 'normal') {
    overrides.push(['container-type', 'normal']);
  }

  // z-index on a static flex/grid item creates a stacking context too (views and columns are
  // flex containers), so neutralize regardless of position.
  const zIndex = computed.getPropertyValue('z-index');
  if (zIndex && zIndex !== 'auto') {
    overrides.push(['z-index', 'auto']);
  }

  return overrides;
}


export default class BaseGamifiedComponent extends WcElement {

  static GAME_PHASES = {
    IDLE: 'IDLE',
    READY_TO_PLAY: 'READY_TO_PLAY',
    PLAYING: 'PLAYING',
    COMPLETED: 'COMPLETED',
  };

  contextSubscriptions = [];
  gamePhase = BaseGamifiedComponent.GAME_PHASES.IDLE;
  spotlightEnabled = true;
  _hasFormControls = null;
  _pageHasSubmitAction = null;
  _widgetContainer = null;
  skipGameBlur = true;
  _spotlightReadyPromise = null;
  _spotlightCompletedPromise = null;
  _baseGamifiedStyleEl = null;
  _neutralizedAncestors = [];
  _spotlightResizeSub = null;
  _spotlightReadyTimer = null;
  _spotlightRequestedBySubmit = false;
  _awaitingSubmitOutcome = false;
  _retrySubmitOnStart = false;
  _submitErrorWithoutViewListener = null;

  connectedCallback() {
    super.connectedCallback();

    if (this._baseGamifiedStyleEl) {
      this._baseGamifiedStyleEl.remove();
    }
    this._baseGamifiedStyleEl = document.createElement('style');
    this._baseGamifiedStyleEl.textContent = getBaseGamifiedStyles(this.layoutType);
    this.getRootElement().prepend(this._baseGamifiedStyleEl);

    this.services.state.setState({
      interceptSubmitActions: true,
      emitActionOnSubmit: { eventName: 'START_GAME' },
    });
    this.setGameDataToContext();
    this.setGamePhase(BaseGamifiedComponent.GAME_PHASES.IDLE);

    this._pageHasSubmitAction = this._detectPageSubmitAction();
    this._widgetContainer = this.getWidgetContainerNode()?.parentElement;

    this.services.eventEmitter.on('START_GAME', this._handleStartGameEvent.bind(this));
    this._submitErrorWithoutViewListener = this.services.eventEmitter.on(
      SysEventTypes.SUBMIT_REQUEST_ERROR_WITHOUT_VIEW,
      this._handleSubmitErrorWithoutView,
    );

    this.connectToForm(this.onAllFormControlsValid);

    this.contextSubscriptions = [
      this.services.context.on(ContextEvents.RECORD_DELETED, this._handleContextRecord.bind(this))
    ];
  }

  disconnectedCallback() {
    super.disconnectedCallback();

    if (this._baseGamifiedStyleEl) {
      this._baseGamifiedStyleEl.remove();
      this._baseGamifiedStyleEl = null;
    }

    this.services.state.setState({interceptSubmitActions: false});
    this._submitErrorWithoutViewListener?.off();
    this._submitErrorWithoutViewListener = null;

    this.waitForSpotlightCompleted()
      .then(() => {
        this._removeSpotlightClasses();
      });

    // order important
    this.contextSubscriptions.forEach(subscription => subscription.off());
    this.deleteDataFromContext();
    // ---
  }

  setGamePhase = (newPhase) => {
    if (this.gamePhase === newPhase) {
      return;
    }

    const oldPhase = this.gamePhase;
    const wasPlaying = oldPhase === BaseGamifiedComponent.GAME_PHASES.PLAYING;
    const revertedToIdle = oldPhase === BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY
      && newPhase === BaseGamifiedComponent.GAME_PHASES.IDLE;

    this.gamePhase = newPhase;

    this._applyPhaseClasses(newPhase);

    if (newPhase === BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY) {
      this._armSpotlightReady();

    } else if (wasPlaying) {
      const delay = this._getCompletionAnimationDelay();
      this._spotlightCompletedPromise = new Promise(resolve => {
        setTimeout(() => {
          this.onSpotlightCompleted();

          this.services.eventEmitter.on(SysRouterEvent.NAVIGATION_END, () => {
            this._removeSpotlightClasses()
          });

          resolve();
        }, delay);
      });

    } else if (revertedToIdle) {
      // Form turned invalid again — unwind the fog and restore authored styles, otherwise the
      // widget stays fogged and pointer-frozen until a navigation happens. Cancel the pending
      // spotlight-ready timer too, so onSpotlightReady animations (and waitForSpotlightReady
      // chains like the wheel's auto-spin) don't fire on an idle component.
      clearTimeout(this._spotlightReadyTimer);
      this._spotlightReadyPromise = null;
      this._removeSpotlightClasses();
    }
  };

  isReadyToPlay = () => this.gamePhase === BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY;

  isStarted = () => this.gamePhase === BaseGamifiedComponent.GAME_PHASES.PLAYING;

  onAllFormControlsValid = () => {
    // Hook for subclasses to override (e.g. jelly animation, pulse, etc.)
  };

  onGameStarted = () => {
    this.setGamePhase(BaseGamifiedComponent.GAME_PHASES.PLAYING);
  };

  onGameCompleted = () => {
    this.setGamePhase(BaseGamifiedComponent.GAME_PHASES.COMPLETED);
    return this._spotlightCompletedPromise || Promise.resolve();
  };

  onSpotlightReady = () => {
    // Override in child components to start component-specific ready-to-play animations
  };

  onSpotlightCompleted = () => {
    // Override in child components to trigger post-completion result animations
  };

  onSubmitFailedWithoutView = () => {
    // Override in child components whose result presentation outgrows their own area, to put it back
    // in place: the page stays on the game, and the button beside it has to stay reachable
  };

  waitForSpotlightReady = () => this._spotlightReadyPromise || Promise.resolve();

  waitForSpotlightCompleted = () => this._spotlightCompletedPromise || Promise.resolve();

  /**
   * Whether the spotlight has anything to say on this page. It is a hand-over effect: the form is
   * done, here is the game. A page with a form always has that moment. A page without one has the
   * game there from the start, so the effect only makes sense once a submit is fired and the
   * visitor has asked to be shown it - playing the game directly is not asking for a transition.
   */
  _shouldShowSpotlight = () => this._hasFormControls || this._spotlightRequestedBySubmit;

  _getSpotlightAnimationDelay = () => {
    const shouldAnimate = this.spotlightEnabled
      && this._shouldShowSpotlight()
      && !this.services.config.getConfig(PreviewMode.DEMO)
      && !this.isUpdatingRenderMode();
    return shouldAnimate ? SPOTLIGHT_ANIMATION_DURATION_S * 1000 : 0;
  };

  _getCompletionAnimationDelay = () => {
    const shouldWait = !this.services.config.getConfig(PreviewMode.DEMO)
      && !this.isUpdatingRenderMode();
    return shouldWait ? SPOTLIGHT_ANIMATION_DURATION_S * 1.5 * 1000 : 0;
  };

  /**
   * The phase's CSS classes on the host. Lifting the game clear of the fog is one of them, which is
   * why this is not only the business of a phase CHANGE: a form-less page is already ready when a
   * submit raises the fog, and a game left unlifted would sit under it.
   */
  _applyPhaseClasses = (phase) => {
    const host = this.getHostElement();
    if (!host) {
      return;
    }

    const phaseClassMap = {
      [BaseGamifiedComponent.GAME_PHASES.IDLE]: 'cl-game-phase-idle',
      [BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY]: 'cl-game-phase-ready-to-play',
      [BaseGamifiedComponent.GAME_PHASES.PLAYING]: 'cl-game-phase-playing',
      [BaseGamifiedComponent.GAME_PHASES.COMPLETED]: 'cl-game-phase-completed',
    };
    const addClass = phaseClassMap[phase];

    if (addClass && this._shouldShowSpotlight()) {
      host.classList.add(addClass);
    }

    // remove after add to prevent element blinking
    host.classList.remove(
      ...Object.values(phaseClassMap).filter(c => c !== addClass)
    );
  };

  /**
   * Shows the game and starts the wait its animation needs. Both are the same moment, so they are
   * armed together - and re-armed whenever a submit asks again, since the wait a caller like the
   * wheel chains onto has to be the one belonging to the spotlight now running, not an earlier one.
   */
  _armSpotlightReady = () => {
    const delay = this._getSpotlightAnimationDelay();
    this._applyPhaseClasses(this.gamePhase);
    this._applySpotlightClasses();
    clearTimeout(this._spotlightReadyTimer);
    this._spotlightReadyPromise = new Promise(resolve => {
      this._spotlightReadyTimer = setTimeout(() => {
        this.onSpotlightReady();
        resolve();
      }, delay);
    });
  };

  _handleStartGameEvent = () => {
    if (!this.services.form.isValid()) {
      return;
    }

    // The game was played and its submit failed: this press asks for that submit again. The prize is
    // already won and claimed, so nothing is drawn or claimed anew.
    if (this._retrySubmitOnStart) {
      this._retrySubmitOnStart = false;
      this.completeSubmitAction();
      return;
    }

    this._spotlightRequestedBySubmit = true;

    if (this.gamePhase === BaseGamifiedComponent.GAME_PHASES.IDLE) {
      this.setGamePhase(BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY);
      return;
    }

    // A page with no form hands the game over unlocked, so the submit arrives at a game that is
    // already ready. Firing it is still a request to be shown the game, which is the spotlight.
    if (this.gamePhase === BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY) {
      this._armSpotlightReady();
    }
  };

  /**
   * Whether anything on this page can submit. That - not a component's type - is what can hand the
   * game its start: the renderer intercepts a submit fired anywhere on a page holding a game, so an
   * image carrying one reaches the game exactly as a button does.
   */
  _detectPageSubmitAction = () => {
    let pageHasSubmitAction = false;

    try {
      this.documentModel.iterateViewModelAndExecute(this.getModel().path[0], (model) => {
        const modelSubmits = model.props?.handlers?.some(h =>
          h?.actions?.some(a => ['REQUEST', 'SUBSCRIBE_CONTACT'].includes(a.type))
        );
        if (modelSubmits) {
          pageHasSubmitAction = true;
        }
      });
    } catch (e) {
      console.warn(`[Gamified] ${this.constructor.name}: Failed to detect a submit action on the page`, e);
    }

    return pageHasSubmitAction;
  };

  // Breakpoint crossings re-apply authored adaptive styles with plain assignments, which wipe the
  // !important override; such an entry holds the previous breakpoint's snapshot, so drop it and
  // let the next apply pass re-snapshot the current inline value.
  _dropWipedOverrides = () => {
    this._neutralizedAncestors = this._neutralizedAncestors.filter(({el, prop, neutral}) =>
      el.style.getPropertyValue(prop) === neutral
      && el.style.getPropertyPriority(prop) === 'important');
  };

  _neutralizeAncestorStackingContexts = () => {
    if (!this._widgetContainer) {
      return;
    }

    try {
      this._dropWipedOverrides();

      const ancestors = collectParentNodesUntil(this.getHostElement(), this._widgetContainer);
      if (!ancestors) {
        console.warn(`[Gamified] ${this.constructor.name}: widget container not reached from game host, skipping stacking-context neutralization`);
        return;
      }

      ancestors.forEach(el => {
        const view = el.ownerDocument.defaultView || window;
        const computed = view.getComputedStyle(el);

        collectStackingContextOverrides(computed).forEach(([prop, neutral]) => {
          this._neutralizedAncestors.push({
            el,
            prop,
            neutral,
            prevValue: el.style.getPropertyValue(prop),
            prevPriority: el.style.getPropertyPriority(prop),
          });
          el.style.setProperty(prop, neutral, 'important');
        });
      });
    } catch (e) {
      console.warn(`[Gamified] ${this.constructor.name}: failed to neutralize ancestor stacking contexts`, e);
    }
  };

  _restoreAncestorStackingContexts = () => {
    try {
      for (let i = this._neutralizedAncestors.length - 1; i >= 0; i--) {
        const {el, prop, prevValue, prevPriority} = this._neutralizedAncestors[i];
        if (prevValue) {
          el.style.setProperty(prop, prevValue, prevPriority);
        } else {
          el.style.removeProperty(prop);
        }
      }
    } catch (e) {
      console.warn(`[Gamified] ${this.constructor.name}: failed to restore ancestor styles`, e);
    } finally {
      this._neutralizedAncestors = [];
    }
  };

  _applySpotlightClasses = () => {
    if (!this.spotlightEnabled || !this._shouldShowSpotlight()) {
      return;
    }

    const demoMode = this.services.config.getConfig(PreviewMode.DEMO);
    if (demoMode) {
      return;
    }

    if (this.isUpdatingRenderMode()) {
      return;
    }

    if (this._widgetContainer && this._shouldShowSpotlight()) {
      this._widgetContainer.classList.add(GAME_SPOTLIGHT_WIDGET_CLASS);
      this._neutralizeAncestorStackingContexts();

      if (!this._spotlightResizeSub && this.resizeListener) {
        // Breakpoint crossings re-apply authored adaptive styles with plain style[key] = value
        // assignments, which wipe the !important overrides — re-neutralize after they run.
        this._spotlightResizeSub = this.resizeListener.on(DefaultMediaQueryListener.changeEventName, () => {
          setTimeout(() => {
            if (this._spotlightResizeSub) {
              this._neutralizeAncestorStackingContexts();
            }
          });
        });
      }

      if (
        Object.values(InAppLayoutType)
          .concat([LayoutType.CONTENT_LOCKER, LayoutType.FLOATING_BAR])
          .includes(this.layoutType)
      ) {
        this._widgetContainer.classList.add(GAME_SPOTLIGHT_WIDGET_SKIP_SCALE_CLASS);
      }
    }

    this.services.eventEmitter.emit(WidgetToEditorEventType.GAME_PHASE_READY_TO_PLAY, true);
  };

  _removeSpotlightClasses = () => {
    if (this._spotlightResizeSub) {
      this._spotlightResizeSub.off();
      this._spotlightResizeSub = null;
    }
    this._restoreAncestorStackingContexts();

    if (this._widgetContainer && this._widgetContainer.classList) {
      this._widgetContainer.classList.remove(GAME_SPOTLIGHT_WIDGET_CLASS);
      this._widgetContainer.classList.remove(GAME_SPOTLIGHT_WIDGET_SKIP_SCALE_CLASS);
    }

    this.services.eventEmitter.emit(WidgetToEditorEventType.GAME_PHASE_COMPLETED, true);
  };

  connectToPrizePool = (prizeLoadedCallback, prizeUpdatedCallback) => {
    if (this.isStaticRenderMode()) {
      this.prizePool = this.services.prizePoolFactory.get(this.getProps().content.prize, this.getModel().id);
      this._loadPrizePool(prizeLoadedCallback);
    } else {
      let firstPrizePoolUpdatedEvent = true;

      if (this.getProps().content.prize.model === 'FIXED') {
        firstPrizePoolUpdatedEvent = false;

        this.prizePool = this.services.prizePoolFactory.get(this.getProps().content.prize, this.getModel().id);
        this.prize = this.getProps().content.prize.data;
        this.setLastPrizeToContext();

        if (prizeLoadedCallback) {
          prizeLoadedCallback();
        }
      }

      this.services.eventEmitter.on(PrizePoolEvents.PRIZE_POOL_UPDATED, async ({ componentId, prizePool }) => {
        // a widget holds one pool per prize-carrying component, so a push is only this component's
        // when it is addressed to it - applying somebody else's would show the wrong prize
        if (this.getModel().id !== componentId) {
          return;
        }

        this.prizePool = this.services.prizePoolFactory.get(prizePool, this.getModel().id);
        this.prize = await this.prizePool.getPrize();
        this.setLastPrizeToContext();
        this.publishPrizeNavigationTargets();

        if (firstPrizePoolUpdatedEvent) {
          firstPrizePoolUpdatedEvent = false;

          if (prizeLoadedCallback) {
            prizeLoadedCallback();
          }

          return;
        }

        if (prizeUpdatedCallback) {
          prizeUpdatedCallback();
        }
      });

      if (this.getProps().content.prize.model !== 'FIXED') {
        // fix for components that present in widget when editor is loading
        setTimeout(() => {
          this.services.eventEmitter.emit(PrizePoolEvents.REQUEST_PRIZE_POOL, this.getModel().id);
        });
      }
    }
  }

  /**
   * Loading asks WHICH prize this visitor won and nothing about its code.
   *
   * A code minted per winner is taken out of the merchant's stock by the asking, so a widget nobody
   * ever plays must spend none: the channels that carry a code stay empty until the visitor starts
   * a game, which is what `claimAndPublishPrize` is for. What the load does buy is the prize itself
   * - the game needs to know where to land before it can animate anything.
   */
  _loadPrizePool = (prizeLoadedCallback) => {
    this.componentResourceManager.getPending().increment();
    this.prizePool.load().then(async () => {
      this.componentResourceManager.getPending().decrement();
      this.prize = await this.prizePool.getPrize();
      this.publishPrizeNavigationTargets();

      if (prizeLoadedCallback) {
        prizeLoadedCallback();
      }
    }, (error) => {
      // the pending resource is deliberately NOT released: rendering waits on it, so a pool that
      // cannot be handed out - no usable options, or the request failed - leaves the widget
      // unshown. A game the visitor can play for a prize that does not exist is worse than no game.
      console.error('BaseGamifiedComponent: prize pool unavailable, the widget stays hidden', error);
    });
  }

  /**
   * The inherited submit call, captured before this class shadows it. `completeSubmitAction` is a
   * class field on WcElement rather than a prototype method, so `super` cannot reach it; subclass
   * fields initialise after the parent's, which is what makes this line see the original. It must
   * stay directly above the override - reordering the two silently captures undefined.
   */
  _inheritedCompleteSubmitAction = this.completeSubmitAction;

  /**
   * Every submit a game fires is routed by the prize that won, so the won option's destination
   * rides the call. It is stated even when the prize names no page: `isGameSubmit` is what tells
   * the action to stop consulting the document-wide submit routing, and a null destination still
   * means "the page after this one", which is a decision, not an absence.
   *
   * Overridden here rather than in each game so all of them behave the same - every one of them
   * calls this method and none needs to know about navigation.
   */
  completeSubmitAction = (params) => {
    this._awaitingSubmitOutcome = true;
    this._inheritedCompleteSubmitAction({
      ...(params || {}),
      isGameSubmit: true,
      prizeNavigateToViewId: this.getPrizeOption()?.navigateToViewId ?? null,
    });
  }

  /**
   * A submit that fails with no Error page to open navigates nowhere, and navigation is what takes
   * the spotlight down - so the fog would stay over the very button that reports the failure and has
   * re-enabled itself for another try. Lift it, and let the next press of that button send the same
   * submit again.
   */
  _handleSubmitErrorWithoutView = () => {
    if (!this._awaitingSubmitOutcome) {
      return;
    }

    this._awaitingSubmitOutcome = false;
    this._retrySubmitOnStart = true;
    this._removeSpotlightClasses();
    // The completed phase keeps the game enlarged and stacked above the page for the hand-over;
    // without a phase class it sits back in place instead of covering the button.
    this._applyPhaseClasses(null);
    this.onSubmitFailedWithoutView();
  };

  /**
   * Tells the document model where this game's prizes can send the visitor, so the navigation graph
   * describes the branches a prize creates. The pool is fetched after the model is built, so this
   * runs when the pool resolves rather than at connect time; the model invalidates its cached graph.
   */
  publishPrizeNavigationTargets = () => {
    // Optional at every step: this is a side channel that only enriches the navigation graph, and a
    // throw here would land inside the pool-load callback and leave the widget unrendered.
    const options = this.prizePool?.getModel?.()?.options;

    if (!options) {
      return;
    }

    const fromViewId = this.documentModel?.getViews?.()[this.getModel().path[0]]?.id;

    if (!fromViewId) {
      return;
    }

    this.documentModel.setPrizeNavigationTargets?.(
      fromViewId,
      options.map(option => option.config?.navigateToViewId ?? null),
    );
  }

  getPrizeOption = () => {
    return this.prize;
  }

  /**
   * The code, and the three channels that carry it, at the moment the visitor commits to playing.
   *
   * A code reaches a visitor three ways and a game writes all of them: the already-played storage
   * key, the `<componentId>.*` context records an author's merge tags read, and the
   * `lastPromoCode` record a Promocode on a later view reads. All three are written from a CLAIMED
   * code - the prize held since the load names the won option and carries no code at all.
   *
   * The caller does not wait for it. Game start handlers are synchronous and their animation begins
   * immediately; the channels are read later, on a following view, and every reader re-renders when
   * a record changes. A claim that fails publishes nothing, so no channel ever carries a code that
   * does not exist, and the rejection never reaches the click handler that started the game.
   */
  claimAndPublishPrize = () => {
    return this.prizePool.claimCode()
      .then(async () => {
        this.prize = await this.prizePool.getPrize();

        this.savePrizeOptionToStorage();
        this.setGameDataToContext();
        this.setLastPrizeToContext();
      })
      .catch((error) => {
        console.error('BaseGamifiedComponent: the reward could not be claimed, nothing was published', error);
      });
  }

  connectToForm = (allControlsAreValidCb, emptyFormDelayMs = 1_000) => {
    if (this.isUpdatingRenderMode()) {
      return;
    }

    let controlsCount = 0;
    this.documentModel.iterateViewModelAndExecute(this.getModel().path[0], (model) => {
      if (['INPUT', 'MULTIPLE_INPUT'].includes(model.type)) {
        controlsCount++;
      }
    });

    this._hasFormControls = controlsCount > 0;

    // Nothing to fill in means nothing to unlock: the game is playable from the start, whether or
    // not the page also carries a submit action. Such an action remains a way to ask for the
    // spotlight, but the game no longer waits on one.
    if (controlsCount === 0) {
      setTimeout(() => {
        this.setGamePhase(BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY);
        allControlsAreValidCb();
      }, emptyFormDelayMs);
    }

    this.services.form.on(FormControlEvents.validationStatusChanged, (status) => {
      if (status === 'invalid') {
        if (this.gamePhase === BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY) {
          this.setGamePhase(BaseGamifiedComponent.GAME_PHASES.IDLE);
        }
      }
    });

    this.services.form.on(FormGroupEvents.validationChecked, (allControlsAreValid) => {
      if (allControlsAreValid) {
        allControlsAreValidCb();

        // Auto-enter READY_TO_PLAY for widgets WITHOUT a submit button
        if (!this._pageHasSubmitAction && this._hasFormControls) {
          this.setGamePhase(BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY);
        }

      } else {
        // Revert spotlight if form becomes invalid
        if (this.gamePhase === BaseGamifiedComponent.GAME_PHASES.READY_TO_PLAY) {
          this.setGamePhase(BaseGamifiedComponent.GAME_PHASES.IDLE);
        }
      }
    });
  }

  setLastPrizeToContext = () => {
    const prizeOption = this.getPrizeOption();

    this.services.context.addRecord(LAST_PROMOCODE_RECORD_KEY, {
      recordKey: LAST_PROMOCODE_RECORD_KEY,
      id: LAST_PROMOCODE_RECORD_KEY,
      label: 'PROMO_CODE_VALUE',
      value: prizeOption?.value || null,
      ...this.getPromoCodeEmptiness(),
      viewIndex: this.getModel().path?.[0],
      sourceId: this.getModel().id,
      initialData: {
        fallbackValue: '',
        exampleValue: 'PROMO_10',
      },
    });
  }

  /**
   * A prize that is not a code leaves both promo code records empty, and says it did so on purpose:
   * a merge tag reading an empty record otherwise falls back to its example, and a preview would
   * print a code for a prize that has none.
   */
  getPromoCodeEmptiness = () => {
    return this.getPrizeOption()?.codeType === PrizeCodeType.NO_CODE ? {intentionallyEmpty: true} : {};
  }

  savePrizeOptionToStorage = () => {
    // The "already played" storage key must match the pool ids published on the widget
    // variant; stripped documents carry no pool id in props, so key by the resolved
    // pool's id and keep the props id only as a fallback for unresolved pools.
    const prizePoolId = this.prizePool?.getModel()?.id || this.getProps().content.prize.id;
    this.services.config.getConfig('storage')?.set(prizePoolId, this.prize.id);
  }

  setGameDataToContext = () => {
    const componentModel = this.getModel();
    this.services.context.addRecord(`${componentModel.id}.promoCodeLabel`, {
      recordKey: `${componentModel.id}.promoCodeLabel`,
      id: 'promoCodeLabel',
      label: 'PROMO_CODE_LABEL',
      value: this.prize?.label || null,
      viewIndex: this.getModel().path[0],
      sourceId: this.getModel().id,
      initialData: {
        fallbackValue: '',
        exampleValue: '10%',
      },
    });
    this.services.context.addRecord(`${componentModel.id}.promoCode`, {
      recordKey: `${componentModel.id}.promoCode`,
      id: 'promoCode',
      label: 'PROMO_CODE_VALUE',
      value: this.prize?.value || null,
      ...this.getPromoCodeEmptiness(),
      viewIndex: this.getModel().path[0],
      sourceId: this.getModel().id,
      initialData: {
        fallbackValue: '',
        exampleValue: 'PROMO_10',
      },
    });
    this.services.context.addRecord(`${componentModel.id}.prizePoolId`, {
      recordKey: `${componentModel.id}.prizePoolId`,
      id: 'prizePoolId',
      label: 'PRIZE_POOL_ID',
      value: this.prizePool?.getModel()?.id || null,
      viewIndex: this.getModel().path[0],
      sourceId: this.getModel().id,
      initialData: {
        fallbackValue: '',
        exampleValue: 'prizePoolId',
      },
    });
    this.services.context.addRecord(`${componentModel.id}.prizePoolOptionId`, {
      id: 'prizePoolOptionId',
      label: 'PRIZE_POOL_OPTION_ID',
      value: this.getPrizeOption()?.id || null,
      viewIndex: this.getModel().path[0],
      sourceId: this.getModel().id,
      initialData: {
        fallbackValue: '',
        exampleValue: 'prizePoolOptionId',
      },
    });
  }

  deleteDataFromContext = () => {
    const componentModel = this.getModel();
    this.services.context.deleteRecord(`${componentModel.id}.promoCodeLabel`);
    this.services.context.deleteRecord(`${componentModel.id}.promoCode`);
    this.services.context.deleteRecord(`${componentModel.id}.prizePoolId`);
    this.services.context.deleteRecord(`${componentModel.id}.prizePoolOptionId`);

    this.services.context.deleteRecord(LAST_PROMOCODE_RECORD_KEY);
  }

  delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  _handleContextRecord = (record) => {
    if (record.key !== LAST_PROMOCODE_RECORD_KEY) {
      return;
    }

    // the last promo code record should remain in context if another gamified component was deleted
    // key assumption - one prize pool for all gamified components
    // promo code component editable mode relies on the record
    // unpredictable result if more than 2 pages with gamified components
    this.services.context.addRecord(LAST_PROMOCODE_RECORD_KEY, {
      ...record.value,
      viewIndex: this.getModel().path[0],
    });
  }
}
