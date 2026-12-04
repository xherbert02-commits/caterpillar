/*
▓█████▄  ██▀███           ▒█████  
▒██▀ ██▌▓██ ▒ ██▒        ▒██▒  ██▒
░██   █▌▓██ ░▄█ ▒        ▒██░  ██▒
░▓█▄   ▌▒██▀▀█▄          ▒██   ██░
░▒████▓ ░██▓ ▒██▒ ██▓    ░ ████▓▒░
 ▒▒▓  ▒ ░ ▒▓ ░▒▓░ ▒▓▒    ░ ▒░▒░▒░ 
 ░ ▒  ▒   ░▒ ░ ▒░ ░▒       ░ ▒ ▒░ 
 ░ ░  ░   ░░   ░  ░      ░ ░ ░ ▒  
   ░       ░       ░         ░ ░  
 ░                 ░              
 */
import * as utils from "./utils.mjs"
import { createSpider, moveSpider } from "./spider.mjs";

const MOD_NAME = "caterpillar";

const FLAG_LENGTH  = 'length';
const FLAG_ENABLED = 'enabled';
const FLAG_SPACING = 'spacing';

const FLAG_TAIL_INDEX = 'tail_index';
const FLAG_TAIL_ITEMS = 'tail_items';
const FLAG_HEAD_ID    = 'head_id';

const FLAG_BODY_TOKEN = 'body_token';
const FLAG_REAR_TOKEN = 'rear_token';
// Token art is expected to face down, as is usual in Foundry. Set for art that faces up.
const FLAG_FACES_UP   = 'faces_up';

// Operation option marking updates made by this module, so they are not followed again
const FOLLOW_OPTION = 'caterpillarFollow';

// Movement IDs issued by this module, a second guard against segments following each other forever
const ownMovements = new Set();

/** Pending follow updates, one promise chain per caterpillar (keyed by head UUID) */
const queues = new Map();

/**
 * Run tasks for one caterpillar strictly one after the other, so that a quick
 * second movement reads the segment positions left behind by the first.
 * @param {String} key
 * @param {Function} task async function
 */
function enqueue(key, task){
  const next = (queues.get(key) ?? Promise.resolve())
    .then(task)
    .catch(err => console.error(`${MOD_NAME} |`, err));
  queues.set(key, next);
  next.then(()=>{ if (queues.get(key) === next) queues.delete(key); });
}

/** Per caterpillar, the state before each movement, so that Ctrl+Z can restore it */
const undoStacks = new Map();
const UNDO_LIMIT = 50;

/** Rotation of a leading token before its movement, keyed by movement ID */
const priorRotations = new Map();

/**
 * Run a task and drop the Ctrl+Z history entries it caused, so that one Ctrl+Z
 * undoes what the user did rather than what this module did in response.
 * @param {Scene} scene
 * @param {Function} isOwn Whether a new history entry was caused by the task
 * @param {Function} task async function
 */
async function withoutHistory(scene, isOwn, task){
  const history = scene.isView ? canvas.tokens.history : [];
  const before = new Set(history);
  try {
    return await task();
  } finally {
    for (let i = history.length-1; i >= 0; --i){
      if (!before.has(history[i]) && isOwn(history[i])) history.splice(i, 1);
    }
  }
}

/**
 * Update the followers and the leader's rotation without adding to the Ctrl+Z history
 * @param {TokenDocument} leader
 * @param {Number} rotation New rotation of the leader
 * @param {Object} destinations Follower destinations keyed by token ID
 */
async function applyToCaterpillar(leader, rotation, destinations){
  const instructions = {};
  for (const [id, destination] of Object.entries(destinations)){
    const movementId = foundry.utils.randomID();
    ownMovements.add(movementId);
    instructions[id] = {
      id: movementId,
      destination,
      constrainOptions: { ignoreWalls: true, ignoreCost: true }
    };
  }

  // Our entries: follower updates, and changes to the leader that don't move it
  const isOwn = entry => entry.type === 'update' && entry.data.every(d =>
    (d._id in destinations) || (d._id === leader.id && d.x === undefined && d.y === undefined));

  const options = { [FOLLOW_OPTION]: true };
  await withoutHistory(leader.parent, isOwn, ()=>Promise.all([
    leader.update({ rotation }, options),
    leader.parent.moveTokens(instructions, { ...options, autoRotate: false, showRuler: false, pan: false })
  ]));
}

/** Segment spacing in pixels */
function getSpacing(token){
  const spacing = token.getFlag(MOD_NAME, FLAG_SPACING) || 1.0;
  return spacing * token.width * token.parent.grid.size;
}

/**
 * Find the caterpillar this token leads, if it is a head or a rear segment.
 * @param {TokenDocument} token
 * @returns {{head: TokenDocument, parts: TokenDocument[], isRear: Boolean}|null}
 */
function getCaterpillar(token){
  const isHead = !!token.getFlag(MOD_NAME, FLAG_ENABLED);
  const headId = isHead ? token.id : token.getFlag(MOD_NAME, FLAG_HEAD_ID);
  const head = headId ? token.parent.tokens.get(headId) : null;
  const tailIds = head?.getFlag(MOD_NAME, FLAG_TAIL_ITEMS);
  if (!tailIds?.length) return null;

  const isRear = !isHead && tailIds.at(-1) === token.id;
  if (!isHead && !isRear) return null;

  // Segments that were deleted by hand are skipped
  const parts = [head, ...tailIds.map(id => token.parent.tokens.get(id))].filter(p => p);
  return { head, parts, isRear };
}

/**
 * Move all other segments along the path that the leading token has just travelled.
 * @param {TokenDocument} leader The head or rear token that was moved
 * @param {Object} movement The movement operation passed to the moveToken hook
 * @param {Number} priorRotation Rotation of the leader before it moved
 */
async function follow(leader, movement, priorRotation){
  const caterpillar = getCaterpillar(leader);
  if (!caterpillar) return;
  const { head, parts, isRear } = caterpillar;

  // Order the segments starting at the leading end
  const chain = isRear ? parts.toReversed() : parts;
  const followers = chain.slice(1);
  if (chain[0].id !== leader.id || !followers.length) return;

  const path = [movement.origin, ...movement.passed.waypoints].map(p => ({x:p.x, y:p.y}));
  const trail = [
    ...path.reverse(),
    ...followers.map(t => ({x:t._source.x, y:t._source.y}))
  ];
  const places = utils.followTrail(trail, chain.length, getSpacing(head));
  if (!places) return;

  // Remember where everything was
  const stack = undoStacks.get(head.uuid) ?? [];
  stack.push({
    leaderId: leader.id,
    start: { x: movement.origin.x, y: movement.origin.y },
    rotation: priorRotation,
    followers: Object.fromEntries(followers.map(t => {
      const {x, y, rotation, elevation, level} = t._source;
      return [t.id, {x, y, rotation, elevation, level}];
    }))
  });
  if (stack.length > UNDO_LIMIT) stack.shift();
  undoStacks.set(head.uuid, stack);

  // The path tangent points towards the leading end. When the rear leads, face the other way.
  // A rotation of zero means facing down, which is half a turn from the 'up' of vAngle.
  const turn = (isRear ? 180 : 0) + (head.getFlag(MOD_NAME, FLAG_FACES_UP) ? 0 : 180);
  const rotationOf = (place, token) => place.angle === null ? token._source.rotation : (place.angle + turn) % 360;
  const { elevation, level } = movement.destination;

  const destinations = Object.fromEntries(followers.map((token, i) => {
    const place = places[i+1];
    return [token.id, {
      x: Math.round(place.x),
      y: Math.round(place.y),
      elevation,
      level,
      rotation: rotationOf(place, token)
    }];
  }));

  await applyToCaterpillar(leader, rotationOf(places[0], leader), destinations);
}


/**
 * The user undid a movement of the head or rear, put the other segments back as well.
 * @param {TokenDocument} leader
 * @param {Object} movement The undoing movement
 */
async function restore(leader, movement){
  const caterpillar = getCaterpillar(leader);
  if (!caterpillar) return;

  const stack = undoStacks.get(caterpillar.head.uuid) ?? [];
  const {x, y} = movement.destination;
  const index = stack.findLastIndex(e => e.leaderId === leader.id && e.start.x === x && e.start.y === y);
  if (index < 0) return;

  // One undone movement may span several recorded steps, drop all of them
  const [entry] = stack.splice(index);
  const destinations = Object.fromEntries(
    Object.entries(entry.followers).filter(([id]) => leader.parent.tokens.has(id)));

  await applyToCaterpillar(leader, entry.rotation ?? leader._source.rotation, destinations);
}


Hooks.on('preMoveToken', (token, movement)=>{
  priorRotations.set(movement.id, token._source.rotation);
  // The module turns the head and rear itself. Foundry's auto-rotation assumes art that
  // faces down and would compete with it.
  if (getCaterpillar(token)) movement.autoRotate = false;
});


// Token movement. Only the user who moved the token updates the other segments.
Hooks.on('moveToken', (token, movement, operation, user)=>{
  const priorRotation = priorRotations.get(movement.id);
  priorRotations.delete(movement.id);
  if (!user.isSelf || operation[FOLLOW_OPTION] || ownMovements.delete(movement.id)) return;

  if (token.getFlag(MOD_NAME, 'isSpider')){
    enqueue(token.uuid, ()=>moveSpider(token, movement.destination));
    return;
  }

  const caterpillar = getCaterpillar(token);
  if (caterpillar){
    const task = (movement.method === 'undo')
      ? ()=>restore(token, movement)
      : ()=>follow(token, movement, priorRotation);
    enqueue(caterpillar.head.uuid, task);
  }
});


// Token rotation, only spiders react to this
Hooks.on('updateToken', (token, change, operation, userId)=>{
  if (userId !== game.user.id || operation[FOLLOW_OPTION]) return;
  if (change.rotation === undefined || change.x !== undefined || change.y !== undefined) return;
  if (token.getFlag(MOD_NAME, 'isSpider')){
    enqueue(token.uuid, ()=>moveSpider(token));
  }
});


// Delete token
Hooks.on('deleteToken', (token, options, userId)=>{
  if (!game.users.activeGM?.isSelf) return;

  const children = [
    ...(token.getFlag(MOD_NAME, FLAG_TAIL_ITEMS) ?? []),
    ...(token.getFlag(MOD_NAME, 'spiderLegs') ?? [])
  ].filter(id => token.parent.tokens.has(id));

  if (children.length){
    withoutHistory(token.parent,
      entry => entry.type === 'delete' && entry.data.every(d => children.includes(d._id)),
      ()=>token.parent.deleteEmbeddedDocuments('Token', children));
  }
});


/** Create the body and rear tokens behind a newly placed head */
async function createTail(token){
  const spacing = getSpacing(token);
  const len = token.getFlag(MOD_NAME, FLAG_LENGTH);
  const tail = [];

  for (let i = 1; i <= len; ++i){
    const data = token.toObject();
    delete data._id;
    delete data._movementHistory;
    delete data.flags[MOD_NAME][FLAG_TAIL_ITEMS];
    Object.assign(data.flags[MOD_NAME], {
      tail: true,
      [FLAG_TAIL_INDEX]: i,
      [FLAG_ENABLED]: false,
      [FLAG_HEAD_ID]: token.id
    });
    // Behind the head: above it when the art faces down, below it when the art faces up
    data.y = Math.round(data.y + (token.getFlag(MOD_NAME, FLAG_FACES_UP) ? spacing : -spacing)*i);
    data.sort = data.sort - i; // Keep each segment below the one in front of it

    const img = token.getFlag(MOD_NAME, (i<len) ? FLAG_BODY_TOKEN : FLAG_REAR_TOKEN);
    if (img){
      data.texture.src = img;
      // A dynamic token ring would otherwise draw its own subject instead of this image
      if (data.ring) data.ring.enabled = false;
    }
    tail.push(data);
  }

  // Neither the new segments nor the flag on the head are separate undo steps
  const ids = [];
  const isOwn = entry => entry.type === 'create'
    ? entry.data.every(d => ids.includes(d._id))
    : entry.type === 'update' && entry.data.every(d => d._id === token.id && d.x === undefined && d.y === undefined);

  await withoutHistory(token.parent, isOwn, async ()=>{
    const created = await token.parent.createEmbeddedDocuments("Token", tail);
    ids.push(...created.map(t => t.id));
    await token.setFlag(MOD_NAME, FLAG_TAIL_ITEMS, ids);
  });
}


// Create token
Hooks.on('createToken', (token, options, userId)=>{
  if (!game.users.activeGM?.isSelf) return;

  if (token.getFlag(MOD_NAME, FLAG_ENABLED) && token.getFlag(MOD_NAME, FLAG_LENGTH)){
    createTail(token);
  }
  if (token.getFlag(MOD_NAME, "isSpider")){
    createSpider(token);
  }
});


// Settings:
Hooks.once("init", () => {
  game.settings.register(MOD_NAME, "snap_to_grid", {
    name: "Snap to grid",
    hint: "Should the tokens automatically snap to grid, or preserve length",
    scope: 'world',
    config: true,
    type: Boolean,
    default: false
  });
});


function createFormGroup(title, ...inputs){
  const group = document.createElement('div');
  group.classList.add('form-group', MOD_NAME);
  const label = document.createElement('label');
  label.textContent = title;
  const fields = document.createElement('div');
  fields.classList.add('form-fields');
  fields.append(...inputs);
  group.append(label, fields);
  return group;
}

function imageSelector(token, flagName, title){
  const picker = foundry.applications.elements.HTMLFilePickerElement.create({
    name: `flags.${MOD_NAME}.${flagName}`,
    type: "imagevideo",
    value: token.flags?.[MOD_NAME]?.[flagName] ?? ""
  });
  return createFormGroup(title, picker);
}

function numberInput(token, flagName, defaultValue, step){
  const input = document.createElement('input');
  input.name = `flags.${MOD_NAME}.${flagName}`;
  input.type = 'number';
  input.step = step;
  input.value = token.flags?.[MOD_NAME]?.[flagName] || defaultValue;
  return input;
}

function inlineLabel(text){
  const label = document.createElement('label');
  label.textContent = text;
  return label;
}


/** Add our fields to the token configuration of a placed token or a prototype token */
function renderConfig(app, element){
  if (!game.user.isGM) return;

  const token = app.token;
  const identity = element.querySelector(".tab[data-tab='identity']");
  const appearance = element.querySelector(".tab[data-tab='appearance']");
  if (!identity || !appearance) return;

  // Parts can be re-rendered, don't add the fields twice
  if (!identity.querySelector(`.form-group.${MOD_NAME}`)){
    const enable = document.createElement("input");
    enable.name = `flags.${MOD_NAME}.${FLAG_ENABLED}`;
    enable.type = 'checkbox';
    enable.title = 'Enable caterpillar control on this token.';
    enable.checked = !!token.flags?.[MOD_NAME]?.[FLAG_ENABLED];

    identity.append(createFormGroup("Caterpillar",
      inlineLabel("Enable"), enable,
      inlineLabel("Length"), numberInput(token, FLAG_LENGTH, 10, 1),
      inlineLabel("Spacing"), numberInput(token, FLAG_SPACING, .75, .05)
    ));
  }

  if (!appearance.querySelector(`.form-group.${MOD_NAME}`)){
    const facesUp = document.createElement("input");
    facesUp.name = `flags.${MOD_NAME}.${FLAG_FACES_UP}`;
    facesUp.type = 'checkbox';
    facesUp.checked = !!token.flags?.[MOD_NAME]?.[FLAG_FACES_UP];

    appearance.append(
      createFormGroup("Caterpillar art faces up", facesUp),
      imageSelector(token, FLAG_BODY_TOKEN, "Token for Caterpillar body"),
      imageSelector(token, FLAG_REAR_TOKEN, "Token for Caterpillar rear")
    );
  }

  app.setPosition();
}

Hooks.on("renderTokenConfig", renderConfig);
Hooks.on("renderPrototypeTokenConfig", renderConfig);
