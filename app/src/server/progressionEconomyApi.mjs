import { runTraining, skipTraining, trainingDefinitions } from '../training.mjs';
import { assertRoutingPlayMode, ROUTING_HUB_SCREEN } from '../playMode.mjs';
import {
  buyShopItem,
  buyWeeklyShopBargain,
  collectGatheringPoint,
  loadGathering,
  loadInventory,
  loadShopCatalog,
  sellShopItem,
  useInventoryItem
} from '../economy.mjs';
import { storageRefusingDungeonExploration } from '../dungeonExploration.mjs';
import { sellEquipmentInstance } from '../equipmentSale.mjs';
import { recordAcademyMapVisitFact } from '../graduationEnding.mjs';
import { annotateInventoryItemActions, loadInventoryItemActionSources } from './inventoryUsability.mjs';
import { captureSave } from './conversationTurnExclusion.mjs';
import { requestInputError } from './httpHelpers.mjs';

export function canHandleProgressionEconomyApiRoute(method, pathname) {
  return (
    (method === 'POST' && pathname === '/api/training/run') ||
    (method === 'POST' && pathname === '/api/training/skip') ||
    (method === 'GET' && pathname === '/api/inventory') ||
    (method === 'POST' && pathname === '/api/inventory/use') ||
    (method === 'GET' && pathname === '/api/gathering') ||
    (method === 'POST' && pathname === '/api/gathering/collect') ||
    (method === 'GET' && pathname === '/api/shop') ||
    (method === 'POST' && pathname === '/api/shop/buy') ||
    (method === 'POST' && pathname === '/api/shop/buy-bargain') ||
    (method === 'POST' && pathname === '/api/shop/sell') ||
    (method === 'POST' && pathname === '/api/shop/sell-equipment')
  );
}

const PARAMETERS_PATH = 'game_data/runtime/player_parameters.json';
const INVENTORY_PATH = 'game_data/player_inventory.json';
const EQUIPMENT_PATH = 'game_data/player_equipment.json';
const GATHERING_STOCK_PATH = 'game_data/gathering_stock.json';
const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';

// The words the actions turn a request down with (economy.mjs, equipmentSale.mjs). Any other failure is the server's.
const REQUEST_REJECTIONS = new Set([
  'quantity_must_be_positive_integer',
  'unknown_shop_item',
  'unknown_inventory_item',
  'unsellable_item',
  'item_is_not_usable',
  'insufficient_money',
  'insufficient_item_quantity',
  'gathering_point_id_required',
  'unknown_gathering_point',
  'gathering_stock_empty',
  'weekly_bargain_sold_out',
  'equipment_instance_id_required',
  'unknown_equipment_instance',
  'equipment_instance_equipped'
]);

function assertTrainingRequest(body) {
  if (!trainingDefinitions.some((training) => training.id === body.training_id)) {
    throw requestInputError(`unknown training: ${JSON.stringify(body.training_id)}`, 'TRAINING_UNKNOWN');
  }
  if (body.random_seed !== undefined && !Number.isFinite(body.random_seed)) {
    throw requestInputError(`random_seed must be a number: ${JSON.stringify(body.random_seed)}`, 'TRAINING_RANDOM_SEED_INVALID');
  }
}

// Runs one inventory action in one save section and answers it: `act` reads, judges and writes, and a rejection it throws
// is the caller's 400; any other failure passes as it is. A collect or trade made on the open academy map also becomes a
// fact of that visit (graduationEnding.mjs recordAcademyMapVisitFact), so the guide hears it if the player comes back
// without entering; `visitFact` names it from the result. It is recorded in the same section, outside the 400 wrapping: a
// failure to record is a server fault, not a request error. So is the refusal of a request whose save was left (409).
// `undo` is every file the action writes: an action that fails partway leaves them as they were.
async function answerInventoryAction({ res, sendJson, save, undo, act, visitFact = null }) {
  let rejection = null;
  let result;
  try {
    result = await save.commit(async () => {
      let acted;
      try {
        acted = await act();
      } catch (error) {
        if (REQUEST_REJECTIONS.has(error.message)) rejection = error;
        throw error;
      }
      if (visitFact) await recordAcademyMapVisitFact({ root: save.root, ...visitFact(acted) });
      return acted;
    }, { undo });
  } catch (error) {
    if (rejection === null) throw error;
    return sendJson(res, { error: rejection.message }, 400);
  }
  return sendJson(res, result);
}

export async function handleProgressionEconomyApi({ req, res, url, context, sendJson, readBody, activePlayMode }) {
  // The reads answer without a save; everything that changes the play state needs a loadable active save.
  if (req.method !== 'GET') assertRoutingPlayMode(activePlayMode, `${req.method} ${url.pathname}`);
  const root = context.activeRoot ?? context.root;

  if (req.method === 'GET' && url.pathname === '/api/inventory') {
    const [inventory, sources] = await Promise.all([
      loadInventory({ root }),
      loadInventoryItemActionSources({ root })
    ]);
    return sendJson(res, annotateInventoryItemActions(inventory, sources));
  }
  if (req.method === 'GET' && url.pathname === '/api/gathering') {
    return sendJson(res, await loadGathering({ root }));
  }
  if (req.method === 'GET' && url.pathname === '/api/shop') {
    return sendJson(res, await loadShopCatalog({ root }));
  }

  const save = captureSave({ root });
  const { storage } = save;
  if (req.method === 'POST' && url.pathname === '/api/training/run') {
    const body = await readBody(req);
    assertTrainingRequest(body);
    const result = await save.commit(() => runTraining({
      root, storage: storageRefusingDungeonExploration(storage), trainingId: body.training_id, randomSeed: body.random_seed, postTrainingScreen: ROUTING_HUB_SCREEN
    }), { undo: [PARAMETERS_PATH, RUNTIME_STATE_PATH] });
    return sendJson(res, { ...result, post_content_screen: ROUTING_HUB_SCREEN });
  }
  if (req.method === 'POST' && url.pathname === '/api/training/skip') {
    const result = await save.commit(() => skipTraining({ root, storage: storageRefusingDungeonExploration(storage), postTrainingScreen: ROUTING_HUB_SCREEN }), { undo: [PARAMETERS_PATH, RUNTIME_STATE_PATH] });
    return sendJson(res, { ...result, post_content_screen: ROUTING_HUB_SCREEN });
  }
  if (req.method === 'POST' && url.pathname === '/api/inventory/use') {
    const body = await readBody(req);
    return await answerInventoryAction({
      res,
      sendJson,
      save,
      undo: [PARAMETERS_PATH, INVENTORY_PATH],
      act: async () => {
        const result = await useInventoryItem({ root, storage, itemId: body.item_id, quantity: body.quantity });
        const sources = await loadInventoryItemActionSources({ root });
        return { ...result, inventory: annotateInventoryItemActions(result.inventory, sources) };
      }
    });
  }
  if (req.method === 'POST' && url.pathname === '/api/gathering/collect') {
    const body = await readBody(req);
    return await answerInventoryAction({
      res,
      sendJson,
      save,
      undo: [GATHERING_STOCK_PATH, INVENTORY_PATH, RUNTIME_STATE_PATH],
      act: () => collectGatheringPoint({ root, storage, pointId: body.point_id }),
      visitFact: (result) => ({
        gathered: {
          item_name: result.point.material.name,
          quantity: result.gathered_item.quantity,
          point_name: result.point.display_name,
          location_id: result.point.location_id
        }
      })
    });
  }
  if (req.method === 'POST' && url.pathname === '/api/shop/buy') {
    const body = await readBody(req);
    return await answerInventoryAction({
      res,
      sendJson,
      save,
      undo: [INVENTORY_PATH, RUNTIME_STATE_PATH],
      act: () => buyShopItem({ root, storage, itemId: body.item_id, quantity: body.quantity }),
      visitFact: (result) => ({ trade: { action: 'buy', item_name: result.item.name, quantity: result.quantity } })
    });
  }
  // The weekly bargain is bought whole (one unit, once a week), so the request carries no body fields.
  // weekly_bargain_sold_out / insufficient_money surface as the 400 error code like the sibling buy route.
  if (req.method === 'POST' && url.pathname === '/api/shop/buy-bargain') {
    return await answerInventoryAction({
      res,
      sendJson,
      save,
      undo: [INVENTORY_PATH, RUNTIME_STATE_PATH],
      act: () => buyWeeklyShopBargain({ root, storage }),
      visitFact: (result) => ({ trade: { action: 'buy', item_name: result.weekly_bargain.name, quantity: 1 } })
    });
  }
  if (req.method === 'POST' && url.pathname === '/api/shop/sell') {
    const body = await readBody(req);
    return await answerInventoryAction({
      res,
      sendJson,
      save,
      undo: [INVENTORY_PATH, RUNTIME_STATE_PATH],
      act: () => sellShopItem({ root, storage, itemId: body.item_id, quantity: body.quantity }),
      visitFact: (result) => ({ trade: { action: 'sell', item_name: result.item.name, quantity: result.quantity } })
    });
  }
  // Equipment instances live in a separate one-off surface (player_equipment.json), not the
  // quantity ledger, so they are sold through their own domain, not sellShopItem. The
  // domain's client-facing rejections (unknown_equipment_instance / equipment_instance_equipped)
  // surface as the 400 error code, matching the sibling shop-sell wrapping.
  if (req.method === 'POST' && url.pathname === '/api/shop/sell-equipment') {
    const body = await readBody(req);
    return await answerInventoryAction({
      res,
      sendJson,
      save,
      undo: [EQUIPMENT_PATH, INVENTORY_PATH, RUNTIME_STATE_PATH],
      act: () => sellEquipmentInstance({ root, storage, instance_id: body.instance_id }),
      visitFact: (result) => ({ trade: { action: 'sell', item_name: result.sold_instance.name, quantity: 1 } })
    });
  }
}
