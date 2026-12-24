import {collectVisualAssets} from '@ac-core/shared/interface-visuals.mjs';
import {InterfaceCheckpoint} from './checkpoint';
import {readInterfaceArchive} from '@ac-core/shared/interface-archive-file.mjs';
import {KNOWN_INTERFACE_ROUTES} from '@ac-core/shared/interface-routes.mjs';
import {snapshotInventory,snapshotReviewFiles} from '@ac-core/shared/interface-snapshot.mjs';
import {zipSync,strToU8,gzipSync} from 'fflate';
import {INTERFACE_COMMAND,createInterfaceCapture,compareScreen,compareCaptures,validateInterfaceCapture,type CapturedScreen,type InterfaceCapture,type InterfaceDiscovery,type CapturedTransition,isInterfaceTraversalRoute,isInterfaceChartRoute,safeRoute,MAX_INTERFACE_DISCOVERY_ROUTES,MAX_INTERFACE_SCREENS} from '@ac-core/shared/interface-capture.mjs';
import { UAT_ORIGIN } from '@ac-core/shared/capture.mjs';

const DATA_EXPLORATION_ROUTES = new Set(['#/dashboard/data-exploration', '#/dashboard/data-exploration-2']);
const SKIP_TERMS_NOTICE = 'Skip route with terms notice';

export class InterfaceCaptureController {
  private screens:CapturedScreen[]=[];
  private capture:InterfaceCapture|null=null;
  private stopped=false;
  private discovery:InterfaceDiscovery|undefined;
  private busy=false;
  private explorationTab:number|undefined;
  private checkpoints=new InterfaceCheckpoint();
  private savedBaseline:InterfaceCapture|null|undefined;
  private screenshotAt=-Infinity;
  private checkpointTimer:ReturnType<typeof setTimeout>|undefined;
  private status=document.querySelector<HTMLElement>('#interface-capture-status')!;
  private baseline:InterfaceCapture|null=null;
  private baselinePinned=false;
  private recordingTab:number|undefined;
  private collectedAssets:{origin:string;assets:{url:string;sha256:string;text:string}[];failures:{url:string;reason:string}[]}|null=null;
  constructor(private download:(content:string,type:string,name:string)=>void){
    document.querySelector('#start-interface-run')!.addEventListener('click',()=>void this.fresh());
    document.querySelector('#open-interface-workspace')!.addEventListener('click',()=>void this.openWorkspace());
    document.querySelector('#record-interface-requests')!.addEventListener('click',()=>void this.recordRequests());
    document.querySelector('#export-interface-assets')!.addEventListener('click',()=>void this.assets());
    document.querySelector('#export-interface-bundle')!.addEventListener('click',()=>void this.bundle());
    document.querySelector('#capture-interface-state')!.addEventListener('click',()=>void this.current());
    document.querySelector('#capture-interface-routes')!.addEventListener('click',()=>void this.walk());
    document.querySelector('#resume-interface-routes')?.addEventListener('click',()=>void this.walk(true));
    document.querySelector('#stop-interface-capture')!.addEventListener('click',()=>{this.stopped=true;if(this.explorationTab)void this.command(this.explorationTab,'stop-exploration');});
    document.querySelector('#capture-interface-dialogs')!.addEventListener('click',()=>void this.dialogs());
    document.querySelector('#export-interface-capture')!.addEventListener('click',()=>this.export());
    document.querySelector('#interface-baseline-file')!.addEventListener('change',event=>void this.loadBaseline(event));
    void this.restoreArchive().then(()=>this.restoreRecording());
  }
  private async restoreRecording(){try{const tab=await this.active();const data=await this.command(tab.id,'status');if(data.recording){this.recordingTab=tab.id;this.status.textContent='Recording continues in this tab. Stop to collect the saved states before export.';}}catch{/* No active AlayaCare capture is expected on other tabs. */}}
  private async active(){
    const params=new URLSearchParams(location.search);const target=params.get('tab');
    const tab=target&&/^\d+$/.test(target)?await chrome.tabs.get(Number(target)):(await chrome.tabs.query({active:true,currentWindow:true}))[0];
    if(!tab?.id||!tab.url)throw new Error('Open an AlayaCare tab first.');const origin=new URL(tab.url).origin;createInterfaceCapture(origin);
    if(target&&params.get('origin')!==origin)throw new Error('The source tab changed tenant. Reopen the capture workspace from AlayaCare.');
    return tab as chrome.tabs.Tab&{id:number,url:string};
  }
  private async openWorkspace(){try{const tab=await this.active();await chrome.tabs.create({url:chrome.runtime.getURL('interface-capture.html')+`?tab=${tab.id}&origin=${encodeURIComponent(new URL(tab.url).origin)}`,active:true});}catch(error){this.status.textContent=String(error);}}
  private beginRun(origin:string){
    if(this.capture?.screens.length&&!this.baselinePinned)this.baseline=structuredClone(this.capture);
    this.screens=[];this.collectedAssets=null;this.discovery=undefined;this.capture=createInterfaceCapture(origin);
    this.capture.run={id:crypto.randomUUID(),startedAt:this.capture.capturedAt,extensionVersion:chrome.runtime?.getManifest?.().version??'unknown',label:(document.querySelector<HTMLInputElement>('#interface-run-label')?.value??'').trim().slice(0,200)};
  }
  private async fresh(){if(this.busy||this.recordingTab){this.status.textContent='Stop capture and recording before starting a fresh snapshot.';return;}try{const tab=await this.active();this.beginRun(new URL(tab.url).origin);await this.saveArchive();this.status.textContent='Fresh snapshot started. Earlier states will not count as visits in this run; the prior archive is retained as the comparison baseline in this workspace.';}catch(error){this.status.textContent=String(error);}}
  private async screenshot(tab:chrome.tabs.Tab&{id:number},screen:CapturedScreen){
    const delay=550-(performance.now()-this.screenshotAt);if(delay>0)await new Promise(resolve=>setTimeout(resolve,delay));
    await this.command(tab.id,'hide-extension-ui');
    try{const identity=await this.command(tab.id,'identity');if(identity.route!==screen.route)throw new Error('The source route changed before its screenshot.');if(screen.viewport&&(identity.viewport.width!==screen.viewport.width||identity.viewport.height!==screen.viewport.height))throw new Error('The viewport changed before its screenshot.');const before=await chrome.tabs.query({active:true,windowId:tab.windowId});if(before[0]?.id!==tab.id)throw new Error('The capture tab is not active.');this.screenshotAt=performance.now();const screenshot=await chrome.tabs.captureVisibleTab(tab.windowId,{format:'png'});const after=await chrome.tabs.query({active:true,windowId:tab.windowId});if(after[0]?.id!==tab.id)throw new Error('The active tab changed during capture.');const afterIdentity=await this.command(tab.id,'identity');if(afterIdentity.route!==identity.route||JSON.stringify(afterIdentity.viewport)!==JSON.stringify(identity.viewport))throw new Error('The source route or viewport changed during its screenshot.');screen.screenshot=screenshot;}
    finally{await this.command(tab.id,'restore-extension-ui');}
  }
  private async command(tab:number,action:string,payload:Record<string,unknown>={}){if(action==='assets'&&this.capture)payload={...payload,assetUrls:[...new Set(this.capture.screens.flatMap(screen=>screen.assets.map(asset=>asset.url)))].slice(0,1000)};const captureMode=document.querySelector<HTMLInputElement>('#interface-full-test-data')?.checked?'test-full':'structure';const result=await chrome.tabs.sendMessage(tab,{type:INTERFACE_COMMAND,action,captureMode,...payload});if(!result?.ok)throw new Error(result?.error??'Reload AlayaCare after updating ACtools.');if(chrome.tabs.getZoom){const zoom=await chrome.tabs.getZoom(tab);for(const screen of [result.data?.screen,...(result.data?.screens??[])].filter(Boolean))if(screen.viewport)screen.viewport.browserZoom=zoom;}return result.data;}
  private async restoreArchive(){try{
    let [saved,baseline]=await Promise.all([this.checkpoints.load('current'),this.checkpoints.load('baseline')]);
    if(!saved&&chrome.storage?.local){const data=await chrome.storage.local.get(['ac-interface-checkpoint','ac-interface-baseline-checkpoint']);if(this.capture)return;
      if(data['ac-interface-checkpoint'])saved=readInterfaceArchive(Uint8Array.from(atob(data['ac-interface-checkpoint']),c=>c.charCodeAt(0)));
      if(data['ac-interface-baseline-checkpoint'])baseline=readInterfaceArchive(Uint8Array.from(atob(data['ac-interface-baseline-checkpoint']),c=>c.charCodeAt(0)));
      if(saved){await this.checkpoints.save('current',saved);await this.checkpoints.save('baseline',baseline);await chrome.storage.local.remove?.(['ac-interface-checkpoint','ac-interface-baseline-checkpoint']);}
    }
    const tab=await this.active();if(this.capture||!saved||saved.sourceOrigin!==new URL(tab.url).origin)return;
    this.baseline=baseline;this.savedBaseline=baseline;this.capture=saved;this.screens=saved.screens;this.discovery=saved.coverage.discovery;this.status.textContent=`Restored ${saved.screens.length} captured states from this tenant, including saved pixels and resources.`;
  }catch(error){this.status.textContent=`Saved archive could not be restored: ${String(error)}`;}}
  private checkpoint(){if(this.busy&&this.checkpointTimer)return;clearTimeout(this.checkpointTimer);this.checkpointTimer=setTimeout(()=>{this.checkpointTimer=undefined;void this.saveArchive();},this.busy?5000:500);}
  private async saveArchive(){if(!this.capture)return;try{
    await this.checkpoints.save('current',this.capture);
    if(this.savedBaseline!==this.baseline){await this.checkpoints.save('baseline',this.baseline);this.savedBaseline=this.baseline;}
  }catch(error){this.status.textContent=`Checkpoint failed: ${String(error)} Export this archive before closing the workspace.`;}}
  private remember(origin:string,screen:CapturedScreen){if(!this.capture)this.beginRun(origin);if(this.capture&&this.capture.sourceOrigin!==origin)this.beginRun(origin);const old=this.screens.find(s=>s.route===screen.route&&s.state===screen.state);if(old)screen.id=old.id;this.screens=this.screens.filter(s=>s.route!==screen.route||s.state!==screen.state);if(this.screens.length>=MAX_INTERFACE_SCREENS)throw new Error('500-state archive limit reached. Export before starting another archive.');this.screens.push({...screen});const visualAssets=this.capture?.visualAssets;const transitions=this.capture?.transitions;const workflowReport=this.capture?.workflowReport;const run=this.capture?.run;const capturedAt=this.capture?.capturedAt;this.capture=createInterfaceCapture(origin,this.screens,this.capture?.requests??[]);if(run){this.capture.run=run;this.capture.capturedAt=capturedAt!;}this.capture.visualAssets=visualAssets;this.capture.transitions=transitions;this.capture.workflowReport=workflowReport;if(this.discovery)this.capture.coverage.discovery=this.discovery;this.checkpoint();this.status.textContent=`${this.screens.length} states captured across ${this.capture.coverage.routes.length} routes. ${screen.truncated?'Screen tree reached its limit. ':''}${this.diff(screen)}`;return screen.id;}
  private ingest(origin:string,data:{screens:CapturedScreen[];transitions?:CapturedTransition[];report?:NonNullable<InterfaceCapture['workflowReport']>}){const ids=new Map<string,string>();for(const screen of data.screens){const sourceId=screen.id;ids.set(sourceId,this.remember(origin,screen));}if(this.capture){this.capture.transitions=[...(this.capture.transitions??[]),...(data.transitions??[]).map(edge=>({...edge,from:ids.get(edge.from)??edge.from,to:ids.get(edge.to)??edge.to}))].slice(-2000);this.capture.workflowReport=[...(this.capture.workflowReport??[]),...(data.report??[])].slice(-2000);this.checkpoint();}}
  private async dialogs(){if(this.busy)return;this.busy=true;this.stopped=false;try{const tab=await this.active();this.explorationTab=tab.id;this.status.textContent='Opening reviewed dialogs and capturing popup/dismissal states without submitting.';const data=await this.command(tab.id,'explore');this.ingest(new URL(tab.url).origin,data);this.status.textContent=`Dialog capture finished: ${data.screens.length} states, ${data.transitions.length} transitions. Review workflow coverage in the export.`;}catch(error){this.status.textContent=String(error);}finally{this.explorationTab=undefined;this.busy=false;await this.saveArchive();}}

  private diff(screen:CapturedScreen){const before=this.baseline?.screens.find(s=>s.route===screen.route&&s.state===screen.state);return before?`${compareScreen(before,screen).length} structural changes against baseline.`:'';}
  private async current(){if(this.busy)return;this.busy=true;try{const tab=await this.active();const state=(document.querySelector<HTMLInputElement>('#interface-state-name')!.value||'page').trim();const {screen}=await this.command(tab.id,'capture',{state});if(document.querySelector<HTMLInputElement>('#interface-include-screenshot')!.checked){try{await this.screenshot(tab,screen);}catch(error){this.remember(new URL(tab.url).origin,screen);throw new Error(`Structure saved; screenshot failed: ${String(error)}`);}}this.remember(new URL(tab.url).origin,screen);}catch(error){this.status.textContent=String(error);}finally{this.busy=false;await this.saveArchive();}}
  private async walk(resume = false) {
    if (this.busy) return;
    const previous = resume ? this.capture?.coverage.discovery : undefined;
    if (resume && !previous?.pending.length && !previous?.attempts.some(attempt => attempt.status === 'failed')) {
      this.status.textContent = 'No pending or failed routes to resume.';
      return;
    }
    if (resume && this.screens.length >= MAX_INTERFACE_SCREENS) {
      this.status.textContent = 'This archive has 500 states. Export it before starting another archive.';
      return;
    }
    this.busy = true;
    this.stopped = false;
    const key = (route: string) => (safeRoute(route) ?? route).replace(/\/+$/, '');
    const attempts = new Map(previous?.attempts.map(attempt => [key(attempt.route), attempt]));
    const discovery: InterfaceDiscovery = {strategy: 'dom-v2', startedAt: previous?.startedAt ?? new Date().toISOString(),
      finishedAt: '', stopped: false, limit: MAX_INTERFACE_DISCOVERY_ROUTES, attempts: [], pending: []};
    const seen = new Set(resume ? this.screens.filter(screen => screen.state === 'page').map(screen => key(screen.route)) : []);
    const skipped = new Set(resume ? this.capture?.workflowReport?.filter(item => item.action === SKIP_TERMS_NOTICE && item.status === 'skipped').map(item => key(item.route)) : []);
    for (const route of skipped) seen.add(route);
    for (const [route, attempt] of attempts) {
      if (attempt.status !== 'failed') seen.add(route);
    }
    const queue = new Map<string, string>();
    const chartRoutes = new Map<string, string>();
    const enqueue = (routes: string[]) => {
      for (const route of routes) {
        const normalized = key(route);
        const target = chartRoutes.get(normalized) ?? route;
        if (seen.has(normalized) || queue.has(normalized) || /^#\/product-updates\//.test(target)) continue;
        if (queue.size >= MAX_INTERFACE_DISCOVERY_ROUTES) break;
        if (isInterfaceTraversalRoute(target) || chartRoutes.has(normalized)) queue.set(normalized, target);
      }
    };
    const updateDiscovery = () => {
      discovery.attempts = [...attempts.values()];
      discovery.pending = [...queue].filter(([route]) => !seen.has(route)).map(([, route]) => safeRoute(route)!);
      discovery.finishedAt = new Date().toISOString();
      discovery.stopped = this.stopped || discovery.pending.length > 0;
    };
    let source: Awaited<ReturnType<InterfaceCaptureController['active']>> | undefined;
    let started = false;
    let emptyFailures = 0;
    let noticeBlocked = false;
    let passAttempts = 0;
    let runNote = '';
    let finalStatus = '';

    try {
      source = await this.active();
      const tab = source;
      const origin = new URL(tab.url).origin;
      if (resume && this.capture?.sourceOrigin !== origin) throw new Error('Resume must use the same tenant.');
      const wantsScreenshots = document.querySelector<HTMLInputElement>('#interface-route-screenshots')!.checked;
      const includeChart = document.querySelector<HTMLInputElement>('#interface-current-chart')!.checked;
      const exploreDialogs = document.querySelector<HTMLInputElement>('#interface-auto-dialogs')!.checked &&
        document.querySelector<HTMLSelectElement>('#interface-collection-depth')?.value !== 'inventory';
      const {screen: initial}: {screen: CapturedScreen} = await this.command(tab.id, 'capture', {blockNativeDialogs: true});
      const screenshot = async (screen: CapturedScreen) => {
        await chrome.tabs.update(tab.id, {active: true});
        await this.screenshot(tab, screen);
      };
      if (wantsScreenshots) {
        try { await screenshot(initial); }
        catch (error) {
          throw new Error(`Screenshot access is required for this run. Open AC Tools from Chrome’s toolbar on the AlayaCare source tab, then retry. Or turn off route screenshots for a structural run. ${String(error)}`);
        }
      }

      if (!resume) {
        this.beginRun(origin);
        this.remember(origin, initial);
        attempts.set(key(initial.route), {route: initial.route, status: 'captured', actualRoute: initial.route, navigation: 'initial'});
        seen.add(key(initial.route));
        passAttempts += 1;
      }
      this.discovery = discovery;
      this.capture!.coverage.discovery = discovery;
      const collectChartRoutes = async () => {
        const {routes} = await this.command(tab.id, 'chart-routes');
        for (const route of routes ?? []) chartRoutes.set(key(route), route);
      };
      if (includeChart) await collectChartRoutes();
      enqueue(previous?.pending ?? []);
      enqueue(previous?.attempts.filter(attempt => attempt.status === 'failed').map(attempt => attempt.route) ?? []);
      enqueue([...chartRoutes.values()]);
      enqueue(initial.navigationRoutes ?? initial.links.map(link => link.route));
      if (document.querySelector<HTMLInputElement>('#interface-baseline-routes')!.checked && this.baseline) enqueue(this.baseline.coverage.routes);
      if (document.querySelector<HTMLInputElement>('#interface-known-routes')!.checked) enqueue(KNOWN_INTERFACE_ROUTES);
      updateDiscovery();

      await this.command(tab.id, 'start', {recordStates: false});
      started = true;
      this.explorationTab = tab.id;
      const explore = async (route: string) => {
        if (!exploreDialogs || this.stopped || this.screens.length >= MAX_INTERFACE_SCREENS) return;
        try { this.ingest(origin, await this.command(tab.id, 'explore')); }
        catch (error) { this.reportWorkflowFailure(route, 'Capture reviewed dialogs', error); }
      };
      if (!resume) await explore(initial.route);

      for (const [normalized, route] of queue) {
        if (seen.has(normalized)) continue;
        if (this.stopped || passAttempts >= 300 || this.screens.length >= MAX_INTERFACE_SCREENS ||
            (!attempts.has(normalized) && attempts.size >= MAX_INTERFACE_DISCOVERY_ROUTES)) break;
        if (origin === UAT_ORIGIN && DATA_EXPLORATION_ROUTES.has(normalized)) {
          this.reportWorkflow(normalized, SKIP_TERMS_NOTICE, 'skipped', 'This Data Exploration entry point led to a terms notice in Northern Health UAT.');
          skipped.add(normalized);
          seen.add(normalized);
          attempts.delete(normalized);
          updateDiscovery();
          this.checkpoint();
          continue;
        }
        passAttempts += 1;
        this.status.textContent = `Discovering ${passAttempts}/300 this pass · ${safeRoute(route)}`;
        const startedAt = performance.now();
        let leavePending = false;
        try {
          const {screen, navigation} = await this.navigateForCapture(tab.id, origin, route);
          if (!screen) throw new Error('No settled screen returned.');
          seen.add(key(screen.route));
          this.remember(origin, screen);
          attempts.set(normalized, {route: safeRoute(route)!, status: normalized === key(screen.route) ? 'captured' : 'redirected',
            actualRoute: screen.route, durationMs: Math.round(performance.now() - startedAt), navigation});
          emptyFailures = 0;
          if (wantsScreenshots) {
            try {
              await screenshot(screen);
              this.remember(origin, screen);
            } catch (error) {
              this.reportWorkflowFailure(screen.route, 'Capture viewport screenshot', error);
              this.stopped = true;
              runNote = 'Screenshot failed. Page structure was saved. Resume with screenshots off to continue.';
            }
          }
          enqueue(screen.navigationRoutes ?? screen.links.map(link => link.route));
          if (chartRoutes.has(normalized) && !this.stopped) {
            await collectChartRoutes();
            enqueue([...chartRoutes.values()]);
          }
          await explore(screen.route);
        } catch (error) {
          const message = String(error);
          if (attempts.get(normalized)?.status !== 'captured' && attempts.get(normalized)?.status !== 'redirected') {
            leavePending = /native dialog is still open/i.test(message);
            noticeBlocked = leavePending || /native dialog opened on this route/i.test(message);
            if (!leavePending) {
              attempts.set(normalized, {route: safeRoute(route)!, status: 'failed', error: message.slice(0, 1000),
                durationMs: Math.round(performance.now() - startedAt)});
            }
            emptyFailures = /only the application shell|empty mount|retained the previous page content/i.test(message) ? emptyFailures + 1 : 0;
            if (emptyFailures >= 3 || noticeBlocked) {
              this.stopped = true;
              runNote = noticeBlocked
                ? 'Close or cancel the native notice in AlayaCare, then resume.'
                : 'Stopped after three pages without native content.';
            }
          } else {
            this.reportWorkflowFailure(safeRoute(route)!, 'Discover related pages', error);
          }
        } finally {
          if (!leavePending) seen.add(normalized);
          updateDiscovery();
          this.checkpoint();
        }
      }

      const failures = discovery.attempts.filter(attempt => attempt.status === 'failed').length;
      if (!runNote && discovery.pending.length) {
        runNote = this.screens.length >= MAX_INTERFACE_SCREENS || attempts.size >= MAX_INTERFACE_DISCOVERY_ROUTES
          ? 'Archive limit reached. Export before starting another archive.'
          : 'Use Resume to continue the same archive.';
      }
      finalStatus = `${this.screens.length} states saved, ${failures} failed routes, ${discovery.pending.length} pending.${skipped.size ? ` ${skipped.size} terms-gated ${skipped.size === 1 ? 'route' : 'routes'} skipped.` : ''} ${runNote}`;
    } catch (error) {
      finalStatus = String(error);
    } finally {
      clearTimeout(this.checkpointTimer);
      this.checkpointTimer = undefined;
      if (this.discovery === discovery) {
        updateDiscovery();
        if (this.capture?.run) this.capture.run.finishedAt = discovery.finishedAt;
      }
      if (source && started) {
        try {
          await this.collectRecordedRequests(source.id);
        } catch (error) {
          this.reportWorkflowFailure(safeRoute(new URL(source.url).hash)!, 'Collect response shapes', error);
        }
        try {
          this.collectedAssets = {...await this.command(source.id, 'assets'), origin: new URL(source.url).origin};
          await this.collectVisuals(source.id);
        } catch (error) {
          this.reportWorkflowFailure(safeRoute(new URL(source.url).hash)!, 'Collect source assets', error);
        }
        const startingRoute = new URL(source.url).hash;
        if (noticeBlocked) {
          this.reportWorkflow(safeRoute(startingRoute)!, 'Restore source page', 'skipped', 'A native notice needs to be closed first.');
        } else if (isInterfaceTraversalRoute(startingRoute) || isInterfaceChartRoute(startingRoute)) {
          try { await this.command(source.id, 'navigate', {route: startingRoute}); }
          catch (error) {
            this.reportWorkflowFailure(safeRoute(startingRoute)!, 'Restore source page', error);
            finalStatus += ' The source page could not be restored. Inspect the native tab.';
          }
        }
      }
      this.status.textContent = finalStatus;
      this.explorationTab = undefined;
      this.busy = false;
      await this.saveArchive();
    }
  }

  private reportWorkflowFailure(route: string, action: string, error: unknown) {
    this.reportWorkflow(route, action, 'failed', String(error));
  }

  private reportWorkflow(route: string, action: string, status: 'failed' | 'skipped', reason: string) {
    if (!this.capture) return;
    this.capture.workflowReport = [...(this.capture.workflowReport ?? []), {route, action, status,
      reason: reason.slice(0, 1000)}].slice(-2000);
  }

  private async collectRecordedRequests(tabId: number) {
    const recorded = await this.command(tabId, 'stop');
    this.capture?.requests.push(...recorded.requests, ...(recorded.failures ?? []).map((failure: unknown) => ({captureFailure: failure})));
  }

  private async navigateForCapture(tabId: number, origin: string, route: string) {
    const missingReceiver = (error: unknown) => /receiving end|connection|message (?:port|channel)/i.test(String(error));
    try {
      return await this.command(tabId, 'navigate', {route}) as {screen: CapturedScreen; navigation?: 'dom' | 'hash'};
    } catch (error) {
      if (!chrome.tabs.reload || !/only the application shell|empty mount|retained the previous page|did not settle|different route/i.test(String(error))) {
        if (!missingReceiver(error)) throw error;
        for (let retry = 0; retry < 2; retry += 1) {
          await new Promise(resolve => setTimeout(resolve, 300));
          try { return await this.command(tabId, 'navigate', {route}) as {screen: CapturedScreen; navigation?: 'dom' | 'hash'}; }
          catch (retryError) {
            if (!missingReceiver(retryError) || retry === 1) throw retryError;
          }
        }
        throw error;
      }
      try { await this.collectRecordedRequests(tabId); }
      catch (recordingError) { this.reportWorkflowFailure(safeRoute(route)!, 'Collect response shapes before reloading', recordingError); }
      await chrome.tabs.update(tabId, {url: origin + '/' + route});
      await chrome.tabs.reload(tabId);
      for (let retry = 0; retry < 8; retry += 1) {
        try {
          const {screen}: {screen: CapturedScreen} = await this.command(tabId, 'capture', {expected: route, state: 'page', blockNativeDialogs: true});
          try { await this.command(tabId, 'start', {recordStates: false}); }
          catch (recordingError) { this.reportWorkflowFailure(safeRoute(route)!, 'Resume response recording', recordingError); }
          return {screen, navigation: 'reload' as const};
        } catch (retryError) {
          if (!missingReceiver(retryError) || retry === 7) throw retryError;
          await new Promise(resolve => setTimeout(resolve, 300));
        }
      }
      throw error;
    }
  }
  private async loadBaseline(event:Event){try{const file=(event.target as HTMLInputElement).files?.[0];if(!file)return;if(file.size>50*1024*1024)throw new Error('Capture must be smaller than 50 MB.');this.baseline=readInterfaceArchive(new Uint8Array(await file.arrayBuffer()));this.baselinePinned=true;this.status.textContent=`Baseline loaded: ${this.baseline.coverage.routes.length} routes. Capture states to compare.`;}catch(error){this.status.textContent=String(error);}}
  private async collectVisuals(tab:number){
    if(!this.capture)return;
    const references=this.capture.screens.flatMap(screen=>screen.visualResources??[]);
    const data=await this.command(tab,'visual-assets',{references});
    const failures=(data.visualAssets??[]).filter((asset:{url:string;data?:string})=>!asset.data&&new URL(asset.url).origin==='https://accloud-frontend-assets.alayacare.com');
    if(failures.length){const retried=await collectVisualAssets(failures,this.capture.sourceOrigin);const retries=new Map(retried.map(asset=>[asset.url,asset]));data.visualAssets=data.visualAssets.map((asset:{url:string})=>retries.get(asset.url)??asset);}
    const byUrl=new Map((this.capture.visualAssets??[]).map(asset=>[asset.url,asset]));
    for(const asset of data.visualAssets??[])if(!byUrl.get(asset.url)?.data||asset.data)byUrl.set(asset.url,asset);
    let encodedBytes=0;const combined=[...byUrl.values()].slice(0,150).map(asset=>{if(!asset.data)return asset;encodedBytes+=asset.data.length;if(encodedBytes<=24_000_000)return asset;return {...asset,data:undefined,error:'Combined archive visual budget exceeded; narrow the next capture scope.'};});
    validateInterfaceCapture({...this.capture,visualAssets:combined});this.capture.visualAssets=combined;
  }
  private async assetFiles(){
    const tab=await this.active();const origin=new URL(tab.url).origin;
    if(this.capture&&this.capture.sourceOrigin!==origin)throw new Error('Open the captured tenant before exporting its assets or update bundle.');
    if(this.collectedAssets?.origin!==origin)this.collectedAssets=null;
    const activeAssets=await this.command(tab.id,'assets',{stylesOnly:true});await this.collectVisuals(tab.id);
    const candidates=[...new Map([...(this.collectedAssets?.assets??[]),...activeAssets.assets].map(asset=>[asset.url,asset])).values()];
    const failures=[...(this.collectedAssets?.failures??[]),...activeAssets.failures];
    const assets:typeof candidates=[];let bytes=0;
    for(const asset of candidates){bytes+=new TextEncoder().encode(asset.text).length;if(bytes>40_000_000){failures.push({url:asset.url,reason:'Combined bundle asset budget exceeded.'});continue;}assets.push(asset);}
    const files:Record<string,Uint8Array>={};
    for(const asset of this.capture?.visualAssets??[]){if(!asset.data||!asset.sha256)continue;const parts=asset.data.split(',');const raw=asset.data.startsWith('data:image/svg+xml,')?strToU8(decodeURIComponent(parts.slice(1).join(','))):Uint8Array.from(atob(parts.slice(1).join(',')),c=>c.charCodeAt(0));const ext=asset.kind==='font'?asset.data.match(/^data:font\/(\w+)/)?.[1]??'font':asset.data.startsWith('data:image/svg+xml,')?'svg':asset.data.match(/^data:image\/(\w+)/)?.[1]??'image';files[`visual-assets/${asset.sha256}.${ext}`]=raw;}
    for(const [index,asset]of assets.entries())files[`assets/${index}-${asset.sha256.slice(0,16)}.txt`]=strToU8(asset.text);
    files['manifest.json']=strToU8(JSON.stringify({sourceOrigin:origin,capturedAt:new Date().toISOString(),visualAssets:(this.capture?.visualAssets??[]).map(({data,...asset})=>asset),assets:assets.map((asset,index)=>({url:asset.url,sha256:asset.sha256,file:`assets/${index}-${asset.sha256.slice(0,16)}.txt`})),failures,limitations:['Observed same-origin and AlayaCare frontend CDN scripts/styles only. Other origins and unopened lazy modules are outside coverage.','Sources are text evidence; never execute them as an offline vendor app.']},null,2));
    return {files,assets:assets.length,failures:failures.length};
  }
  private downloadZip(files:Record<string,Uint8Array>,name:string){const zip=zipSync(files);if(zip.length>50*1024*1024)throw new Error('Bundle exceeds 50 MB; export the interface archive and assets separately.');const url=URL.createObjectURL(new Blob([new Uint8Array(zip)],{type:'application/zip'}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  private async assets(){try{const data=await this.assetFiles();this.downloadZip(data.files,'alayacare-interface-assets.zip');this.status.textContent=`${data.assets} observed assets archived; ${data.failures} failures.`;}catch(error){this.status.textContent=String(error);}}
  private async bundle(){
    if(this.busy||this.recordingTab){this.status.textContent='Finish discovery and stop recording before exporting the update bundle.';return;}
    if(!this.capture){this.status.textContent='Discover routes or capture a state first.';return;}
    this.busy=true;
    try{const data=await this.assetFiles();const capture=validateInterfaceCapture(this.capture);data.files['interface.json.gz']=gzipSync(strToU8(JSON.stringify(capture)),{level:6});for(const [name,content]of Object.entries(snapshotReviewFiles(capture,this.baseline)))data.files[name]=strToU8(content);data.files['coverage-report.json']=strToU8(JSON.stringify({routes:capture.coverage,workflows:capture.workflowReport??[],transitions:capture.transitions?.length??0},null,2));if(this.baseline)data.files['comparison.json']=strToU8(JSON.stringify(compareCaptures(this.baseline,capture),null,2));data.files['README.txt']=strToU8('Load this ZIP in Webforms Help / Surface coverage / Interface archive. Review coverage and comparison before updating the simulator. Vendor source assets are text evidence, not an executable offline app. Reviewed dialogs and current-chart navigation can be captured automatically. Recorded transitions run locally in Webforms; skipped, failed and unobserved server behaviors are listed in the coverage report.');this.downloadZip(data.files,`alayacare-update-${capture.capturedAt.replace(/[:.]/g,'-')}.zip`);this.status.textContent=`Update bundle exported: ${capture.coverage.routes.length} routes, ${data.assets} assets, ${data.failures} asset failures. Review coverage-report.json for uncaptured routes.`;}
    catch(error){this.status.textContent=String(error);}finally{this.busy=false;}
  }
  private async recordRequests(){try{if(this.recordingTab){const data=await this.command(this.recordingTab,'stop');const recordedTab=await chrome.tabs.get(this.recordingTab);if(recordedTab.url){for(const screen of data.screens??[])this.remember(new URL(recordedTab.url).origin,screen);}if(this.capture)this.capture.requests=[...this.capture.requests,...data.requests,...(data.failures??[]).map((failure:unknown)=>({captureFailure:failure}))];this.recordingTab=undefined;this.status.textContent=`${data.requests.length} response shapes and dialog/menu states saved; ${data.failures?.length??0} recording gaps. Displayed values follow the selected capture mode.`;}else{const tab=await this.active();await this.command(tab.id,'start');this.recordingTab=tab.id;this.status.textContent='Recording response shapes and states after clicks in this tab. Click again to stop before export.';}}catch(error){this.status.textContent=String(error);}finally{await this.saveArchive();}}
  private async export(){
    if(this.busy){this.status.textContent='Finish discovery before export.';return;}
    if(this.recordingTab){this.status.textContent='Stop request recording before export.';return;}
    if(!this.capture){this.status.textContent='Capture a state first.';return;}
    this.busy=true;
    try{
      this.status.textContent='Collecting fonts/images for the offline archive…';
      const tab=await this.active();await this.command(tab.id,'assets',{stylesOnly:true});await this.collectVisuals(tab.id);
      const capture=validateInterfaceCapture(this.capture);
      const bytes=gzipSync(strToU8(JSON.stringify(capture)),{level:6});
      const url=URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:'application/gzip'}));
      const link=document.createElement('a');link.href=url;link.download=`alayacare-interface-${capture.capturedAt.replace(/[:.]/g,'-')}.json.gz`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
      if(this.baseline)this.download(JSON.stringify(snapshotInventory(capture,this.baseline),null,2),'application/json','alayacare-interface-comparison.json');
      this.status.textContent=`Archive exported: ${capture.screens.length} states, ${(capture.visualAssets??[]).filter(a=>a.data).length} embedded visual resources, ${(capture.visualAssets??[]).filter(a=>!a.data).length} missing.`;
    }catch(error){this.status.textContent='Archive export failed: '+String(error);}
    finally{this.busy=false;await this.saveArchive();}
  }

}
