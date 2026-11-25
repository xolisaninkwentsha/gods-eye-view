import { createSaVotingDistrictsLayer } from '../../layers/saVotingDistricts/index.js';
import * as picking from '../../data/pickRegistry.js';
import * as overlays from '../../overlays/worldOverlay.js';

/** Wire the SA voting districts layer into the application catalog. */
export function createApplicationSaVotingDistricts(options) {
  return createSaVotingDistrictsLayer({
    overlayHost: {
      setEntries: overlays.setOverlayEntries,
      setVisible: overlays.setOverlaySourceVisible,
      clearSource: overlays.clearOverlaySource,
      hitTest: overlays.hitTestWorldOverlay,
    },
    picking,
    ...options,
  });
}
