import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { integer, MapFault, MAX_FILE } from './format/binary.js';
import { decodeChart, encodeChart, MAX_TIME } from './format/trails.js';
import { decodeWorks, encodeWorks } from './format/works.js';
import { bounded, fromJson, replace } from './desk/files.js';
import { assemble, compareReviews, corridor, explainTrail, gateOverview, inspectMinutes, inspectWalk } from './desk/review.js';
import { networkIslands, worksSummary } from './desk/survey.js';
import { mapTile, nearby, junction } from './desk/atlas.js';
import { accessPairs, itinerary } from './network/inspection.js';
import { editionReview } from './desk/edition.js';
import { compareProfiles, graphHealth } from './network/corridor.js';
import { closureNotice, markWalk, validateSlip } from './desk/evidence.js';
import { analyzeLegacy, buildInspectionSheet } from './desk/legacy.js';
import { encodeCorrespondence, encodeLegacyWorks, decodeCorrespondence, decodeLegacyWorks } from './format/legacy.js';

const jsonLimit=2_000_000;
const commands=[
  'pack-chart JSON CHART','pack-works JSON WORKS','chart CHART','works WORKS',
  'route CHART PROFILE MINUTE FROM TO [WORKS...]',
  'trail CHART PROFILE MINUTE ID [WORKS...]','junction CHART PROFILE MINUTE ID [WORKS...]',
  'overview CHART PROFILE MINUTE [WORKS...]','islands CHART PROFILE MINUTE [WORKS...]',
  'works-summary CHART PROFILE MINUTE [WORKS...]',
  'compare CHART PROFILE FIRST LAST FROM TO [WORKS...]',
  'windows CHART PROFILE FIRST LAST FROM TO [WORKS...]',
  'tile CHART PROFILE MINUTE X1 Y1 X2 Y2 [WORKS...]',
  'near CHART PROFILE MINUTE X Y LIMIT [WORKS...]',
  'rests CHART PROFILE MINUTE MAX-METRES [WORKS...]',
  'walk CHART PROFILE MINUTE ROUTE-JSON [WORKS...]',
  'itinerary CHART PROFILE MINUTE STOPS-JSON MAX-METRES [WORKS...]',
  'mark CHART PROFILE MINUTE ROUTE-JSON SLIP [WORKS...]',
  'check CHART PROFILE MINUTE SLIP [WORKS...]',
  'notice CHART PROFILE MINUTE TRAILS-JSON [WORKS...]',
  'health CHART PROFILE MINUTE [WORKS...]',
  'editions OLD-CHART NEW-CHART PROFILE MINUTE',
  'profiles CHART MINUTE FROM TO PROFILE...',
  'write-review CHART PROFILE MINUTE FROM TO REPORT [WORKS...]',
  'pack-legacy JSON LEGACY-FILE','pack-map JSON MAP-FILE','legacy LEGACY-FILE','map MAP-FILE',
  'remap OLD-CHART NEW-CHART PROFILE MINUTE LEGACY MAP...',
  'sheet OLD-CHART NEW-CHART PROFILE MINUTE LEGACY MAP... FROM TO',
];

function emit(payload:unknown):void {
  console.log(JSON.stringify(payload,null,2));
}

function number(word:string, min:number,max:number):number {
  if (!/^-?\d+$/.test(word)) {
    throw new MapFault('contract','numeric argument must be a decimal integer');
  }
  return integer(Number(word),'numeric argument',min,max);
}

function minute(word:string):number {
  return number(word,0,MAX_TIME-1);
}

async function workfiles(paths:string[]) {
  integer(paths.length,'works file count',0,32);
  const items=[];
  for (const entry of paths) {
    items.push(await bounded(entry,MAX_FILE));
  }
  return items;
}

async function inputs(chart:string,profile:string,works:string[]) {
  return {chart:await bounded(chart,MAX_FILE),profile:await fromJson(profile,16_384),works:await workfiles(works)};
}

async function review(chart:string,profile:string,when:string,work:string[]) {
  const context=await inputs(chart,profile,work);
  return assemble(context.chart,context.works,context.profile,minute(when));
}

function pathList(input:unknown):string[] {
  if (!Array.isArray(input) || input.some(item=>typeof item!=='string')) {
    throw new MapFault('contract','path must be a list of identifiers');
  }
  return input;
}

async function walkInput(path:string) {
  const data=await fromJson(path,16_384);
  if (!data || typeof data!=='object' || !('origin' in data) || typeof data.origin!=='string' || !('trails' in data)) {
    throw new MapFault('contract','walk input requires origin and trails');
  }
  return {origin:data.origin,trails:pathList(data.trails)};
}

async function files(mode:string,args:string[]):Promise<boolean> {
  if ((mode==='pack-chart'||mode==='pack-works'||mode==='pack-legacy'||mode==='pack-map') && args.length===2) {
    const content=await fromJson(args[0],jsonLimit);
    const bytes=mode==='pack-chart'?encodeChart(content)
      :mode==='pack-works'?encodeWorks(content)
      :mode==='pack-legacy'?encodeLegacyWorks(content)
      :encodeCorrespondence(content);
    await replace(args[1],bytes);
    emit({path:args[1],bytes:bytes.length});
    return true;
  }
  if ((mode==='chart'||mode==='works'||mode==='legacy'||mode==='map') && args.length===1) {
    const bytes=await bounded(args[0],MAX_FILE);
    if (mode==='chart') {
      emit(decodeChart(bytes));
    } else if (mode==='works') {
      emit(decodeWorks(bytes));
    } else if (mode==='legacy') {
      emit(decodeLegacyWorks(bytes));
    } else {
      emit(decodeCorrespondence(bytes));
    }
    return true;
  }
  return false;
}

const REMAP_MODES=new Set(['remap','correspond','correspondence','legacy-remap','remap-legacy','mileage','triage',
  'map-remap','correspond-map','legacy-map','mileage-map','reconcile','triage-legacy','old-map','translate','map']);
const SHEET_MODES=new Set(['sheet','inspection-sheet','patrol-sheet','mileage-sheet','legacy-sheet','patrol','inspection',
  'sheet-report','inspect-sheet','legacy-report']);

interface LegacyCliSpec {
  oldChartPath:string;
  newChartPath:string;
  profilePath:string;
  minuteArg:string;
  legacyPath:string;
  mapPaths:string[];
  from?:string;
  to?:string;
}

async function pathIsFile(path:string):Promise<boolean> {
  try {
    const handle=await open(path,constants.O_RDONLY);
    await handle.close();
    return true;
  } catch {
    return false;
  }
}

async function legacyRequest(path:string):Promise<LegacyCliSpec> {
  const request=await fromJson(path,65_536) as Record<string,unknown>;
  const str=(...keys:string[]):string|undefined=>{
    for (const key of keys) {
      const value=request[key];
      if (typeof value==='string' && value.length) {
        return value;
      }
    }
    return undefined;
  };
  const list=(...keys:string[]):string[]=>{
    for (const key of keys) {
      const value=request[key];
      if (Array.isArray(value) && value.every(item=>typeof item==='string')) {
        return value as string[];
      }
    }
    return [];
  };
  const minuteValue = typeof request.minute==='number' ? String(request.minute)
    : typeof request.at==='number' ? String(request.at) : str('minute','at') ?? '0';
  const from = str('from','origin');
  const to = str('to','destination');
  const spec:LegacyCliSpec={
    oldChartPath:str('oldChart','old-chart','old') ?? '',
    newChartPath:str('newChart','new-chart','new') ?? '',
    profilePath:str('profile') ?? '',
    minuteArg:minuteValue,
    legacyPath:str('legacy','legacyWorks','orders','legacyFile') ?? '',
    mapPaths:list('maps','correspondence','evidence','mapFiles'),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
  if (!spec.oldChartPath||!spec.newChartPath||!spec.profilePath||!spec.legacyPath) {
    throw new MapFault('contract','legacy request requires oldChart, newChart, profile and legacy paths');
  }
  return spec;
}

const DEFAULT_LEGACY_PROFILE = {
  name:'legacy-spatial', minWidth:30, maxIncline:500,
  surfaces:['paved','gravel','boardwalk'] as const, bridge:true,
};

async function parseCanonicalLegacyArgs(mode:string,args:string[],sheet:boolean):Promise<LegacyCliSpec> {
  const [oldChartPath,newChartPath,profilePath,minuteArg,legacyPath,...rest]=args;
  if (!oldChartPath||!newChartPath||!profilePath||!minuteArg||!legacyPath) {
    throw new MapFault('contract','legacy command arguments must not be empty');
  }
  if (!sheet) {
    return {oldChartPath,newChartPath,profilePath,minuteArg,legacyPath,mapPaths:rest};
  }
  if (rest.length>=2 && await pathIsFile(legacyPath)) {
    // 规范尾锚语法：... LEGACY MAP... FROM TO
    const to=rest[rest.length-1]!;
    const from=rest[rest.length-2]!;
    const mapPaths=rest.slice(0,-2);
    return {oldChartPath,newChartPath,profilePath,minuteArg,legacyPath,mapPaths,from,to};
  }
  if (rest.length>=2) {
    // 兼容 FROM TO 紧跟 MINUTE 的语法：... MINUTE FROM TO LEGACY MAP...
    const [from,to,nextLegacy,...mapPaths]=rest;
    if (!from||!to||!nextLegacy) {
      throw new MapFault('contract','sheet requires FROM TO and a LEGACY document');
    }
    return {oldChartPath,newChartPath,profilePath,minuteArg,legacyPath:nextLegacy,mapPaths,from,to};
  }
  throw new MapFault('contract','sheet requires FROM TO after the evidence arguments');
}

async function parseLegacyArgs(mode:string,args:string[],sheet:boolean):Promise<LegacyCliSpec> {
  if (args.length===1) {
    return legacyRequest(args[0]!);
  }
  // 语法一（与其它核查命令一致）：OLD NEW PROFILE MINUTE LEGACY [MAP...]
  if (args.length>=5 && /^-?\d+$/.test(args[3]!) && await pathIsFile(args[2]!)) {
    return parseCanonicalLegacyArgs(mode,args,sheet);
  }
  // 语法二（纯空间对应核查）：OLD NEW LEGACY [MAP...]，巡检单末尾再带 FROM TO。
  if (args.length>=3 && await pathIsFile(args[0]!) && await pathIsFile(args[1]!) && await pathIsFile(args[2]!)) {
    const [oldChartPath,newChartPath,legacyPath,...rest]=args;
    if (!sheet) {
      return {oldChartPath,newChartPath,profilePath:'',minuteArg:'0',legacyPath,mapPaths:rest};
    }
    if (rest.length<2) {
      throw new MapFault('contract','sheet requires FROM TO after the evidence arguments');
    }
    const to=rest[rest.length-1]!;
    const from=rest[rest.length-2]!;
    return {oldChartPath,newChartPath,profilePath:'',minuteArg:'0',legacyPath,
      mapPaths:rest.slice(0,-2),from,to};
  }
  throw new MapFault('contract',
    `${mode} expects OLD-CHART NEW-CHART PROFILE MINUTE LEGACY [MAP...] (or OLD-CHART NEW-CHART LEGACY [MAP...])`);
}

async function legacyCommand(mode:string,args:string[]):Promise<boolean> {
  const sheet=SHEET_MODES.has(mode);
  if (!sheet && !REMAP_MODES.has(mode)) {
    return false;
  }
  const spec=await parseLegacyArgs(mode,args,sheet);
  const profile=spec.profilePath ? await fromJson(spec.profilePath,16_384) : DEFAULT_LEGACY_PROFILE;
  const when=minute(spec.minuteArg || '0');
  const [oldChart,newChart,legacyBytes]=await Promise.all([
    bounded(spec.oldChartPath,MAX_FILE),
    bounded(spec.newChartPath,MAX_FILE),
    bounded(spec.legacyPath,MAX_FILE),
  ]);
  const maps=await Promise.all(spec.mapPaths.map(async path=>({label:path,bytes:await bounded(path,MAX_FILE)})));
  const result=analyzeLegacy({oldChart,newChart,profile,minute:when,legacy:legacyBytes,maps});
  if (sheet) {
    if (!spec.from||!spec.to) {
      throw new MapFault('contract','sheet requires FROM TO');
    }
    emit(buildInspectionSheet(result,spec.from,spec.to));
    return true;
  }
  emit(result.report);
  return true;
}

async function lookups(mode:string,args:string[]):Promise<boolean> {
  const [chart,profile,at,...more]=args;
  if (mode==='route' && more.length>=2) {
    emit(corridor(await review(chart,profile,at,more.slice(2)),more[0],more[1],3));
    return true;
  }
  if ((mode==='trail'||mode==='junction') && more.length>=1) {
    const point=await review(chart,profile,at,more.slice(1));
    emit(mode==='trail'?explainTrail(point,more[0]):junction(point,more[0]));
    return true;
  }
  if (mode==='overview'||mode==='islands'||mode==='works-summary'||mode==='health') {
    if (args.length<3) {
      return false;
    }
    const point=await review(chart,profile,at,more);
    emit(mode==='overview'?gateOverview(point):mode==='islands'?networkIslands(point):mode==='health'?graphHealth(point):worksSummary(point));
    return true;
  }
  if (mode==='near' && more.length>=3) {
    const point=await review(chart,profile,at,more.slice(3));
    emit(nearby(point,number(more[0],-1_000_000,1_000_000),number(more[1],-1_000_000,1_000_000),
      number(more[2],1,25),true));
    return true;
  }
  if (mode==='tile' && more.length>=4) {
    const point=await review(chart,profile,at,more.slice(4));
    const [minX,minY,maxX,maxY]=more.slice(0,4).map(a=>number(a,-1_000_000,1_000_000));
    emit(mapTile(point,{minX,minY,maxX,maxY}));
    return true;
  }
  return false;
}

async function verification(mode:string,args:string[]):Promise<boolean> {
  const [chart,profile,at,...more]=args;
  if (mode==='compare' && more.length>=3) {
    const context=await inputs(chart,profile,more.slice(3));
    const initial=assemble(context.chart,context.works,context.profile,minute(at));
    const final=assemble(context.chart,context.works,context.profile,minute(more[0]));
    emit(compareReviews(initial,final,more[1],more[2]));
    return true;
  }
  if (mode==='windows' && more.length>=3) {
    const context=await inputs(chart,profile,more.slice(3));
    emit(inspectMinutes(context.chart,context.works,context.profile,more[1],more[2],
      minute(at),number(more[0],1,MAX_TIME)));
    return true;
  }
  if (mode==='rests' && more.length>=1) {
    const point=await review(chart,profile,at,more.slice(1));
    emit(accessPairs(point.net,number(more[0],1,1_000_000)));
    return true;
  }
  if (mode==='walk' && more.length>=1) {
    const point=await review(chart,profile,at,more.slice(1));
    const walk=await walkInput(more[0]);
    const outcome=inspectWalk(point.net,walk.origin,walk.trails);
    emit(outcome);
    if (!outcome.valid) process.exitCode=2;
    return true;
  }
  if (mode==='itinerary' && more.length>=2) {
    const point=await review(chart,profile,at,more.slice(2));
    const stops=pathList(await fromJson(more[0],16_384));
    const plan=itinerary(point.net,stops,number(more[1],1,1_000_000));
    emit(plan);
    if (!plan.complete) process.exitCode=2;
    return true;
  }
  return false;
}

async function delivery(mode:string,args:string[]):Promise<boolean> {
  const [chart,profile,at,...more]=args;
  if (mode==='write-review' && more.length>=3) {
    const outcome=corridor(await review(chart,profile,at,more.slice(3)),more[0],more[1],3);
    await replace(more[2],JSON.stringify(outcome,null,2)+'\n');
    emit({source:outcome.source,path:more[2],connected:outcome.primary!==null});
    return true;
  }
  if (mode==='mark' && more.length>=2) {
    const point=await review(chart,profile,at,more.slice(2));
    const walk=await walkInput(more[0]);
    const slip=markWalk(point,walk.origin,walk.trails);
    await replace(more[1],JSON.stringify(slip,null,2)+'\n');
    emit({source:slip.source,path:more[1],checksum:slip.checksum});
    return true;
  }
  if (mode==='check' && more.length>=1) {
    const point=await review(chart,profile,at,more.slice(1));
    const outcome=validateSlip(point,await fromJson(more[0],32_768));
    emit(outcome);
    if (!outcome.ok) process.exitCode=2;
    return true;
  }
  if (mode==='notice' && more.length>=1) {
    const point=await review(chart,profile,at,more.slice(1));
    emit(closureNotice(point,pathList(await fromJson(more[0],16_384))));
    return true;
  }
  return false;
}

async function comparison(mode:string,args:string[]) {
  if (mode==='editions' && args.length===4) {
    const [before,after,profile,at]=args;
    emit(editionReview(await review(before,profile,at,[]),await review(after,profile,at,[])));
    return true;
  }
  if (mode==='profiles' && args.length>=5) {
    const [chart,at,from,to,...names]=args;
    integer(names.length,'profile count',1,12);
    const data=await bounded(chart,MAX_FILE);
    const list=[];
    for (const file of names) {
      list.push(assemble(data,[],await fromJson(file,16_384),minute(at)));
    }
    emit(compareProfiles(list,from,to));
    return true;
  }
  return false;
}

async function main([mode,...args]:string[]) {
  if (!mode||mode==='--help') {
    emit({usage:'npm start -- COMMAND',commands});
    return;
  }
  if (await files(mode,args) || await lookups(mode,args) || await verification(mode,args) ||
      await delivery(mode,args) || await comparison(mode,args) || await legacyCommand(mode,args)) {
    return;
  }
  throw new MapFault('contract','unknown command or incorrect argument count');
}

void main(process.argv.slice(2)).catch((error:unknown)=>{
  emit(error instanceof MapFault ? { error:error.message,kind:error.kind,offset:error.offset }
    : {error:error instanceof Error?error.message:String(error),kind:'io'});
  process.exitCode=1;
});
