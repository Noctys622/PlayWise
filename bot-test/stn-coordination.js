'use strict';
const crypto = require('node:crypto');
const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const env = process.env;
const ids = v => (v || '').split(',').map(s=>s.trim()).filter(Boolean);
const categories = ['legal','illegal'];
const statuses = ['disponible','attente','repris'];
const groupTypes=['Gang','Organisation','Cartel'];
const canonicalGroupType=value=>String(value||'').trim().localeCompare('Groupe','fr',{sensitivity:'base'})===0?'Gang':String(value||'').trim();
const groupTypeOf=r=>groupTypes.find(t=>t.localeCompare(canonicalGroupType(r.groupType),'fr',{sensitivity:'base'})===0)||'À classer';
function normalizedGroupType(value){
  if(!value)return '';
  const t=groupTypes.find(t=>t.localeCompare(canonicalGroupType(value),'fr',{sensitivity:'base'})===0);
  if(!t)throw error(400,'Catégorie illégale invalide.');
  return t;
}
const businessTypes=['État','Services publics','Automobile & garages','Restauration & bars','Commerces','Transport & logistique','Loisirs & événementiel','Immobilier','Industrie & artisanat','Médias & communication','Autres'];
const typeOf = r => {const raw=(typeof r.businessType==='string'&&r.businessType.trim())||'Autres';return businessTypes.find(t=>t.localeCompare(raw,'fr',{sensitivity:'base'})===0)||raw;};
function normalizedType(value,records){
  const clean=String(value??'').replace(/\s+/g,' ').trim().slice(0,60)||'Autres';
  const known=[...businessTypes,...records.filter(r=>r.category==='legal').map(typeOf)];
  return known.find(t=>t.localeCompare(clean,'fr',{sensitivity:'base'})===0)||clean;
}

const labels = {legal:'Entreprises',illegal:'Groupes illégaux',disponible:'Disponible',attente:'En attente',repris:'Repris'};
const marker = 'STN_COORDINATION_PRIVATE_V1';
const empty = () => ({records:[],history:[],targets:{},coordination:''});
const error = (status,message) => Object.assign(new Error(message),{status});
let chain = Promise.resolve();
const exclusive = fn => { const task=chain.then(fn); chain=task.catch(()=>{}); return task; };
const max = (s,n) => String(s ?? '').trim().slice(0,n);
const validId = s => /^\d{17,20}$/.test(s);
const eq = (a,b) => {const x=Buffer.from(a||''),y=Buffer.from(b||'');return x.length===y.length && crypto.timingSafeEqual(x,y);};
const secret = () => env.STN_SESSION_SECRET;
const sign = value => {const p=Buffer.from(JSON.stringify(value)).toString('base64url');return p+'.'+crypto.createHmac('sha256',secret()).update(p).digest('base64url');};
const verify = raw => {try{const [p,m]=raw.split('.');if(!eq(m,crypto.createHmac('sha256',secret()).update(p).digest('base64url')))return null;const v=JSON.parse(Buffer.from(p,'base64url'));return v.exp>Date.now()?v:null;}catch{return null;}};
const cookies = req => Object.fromEntries((req.headers.cookie||'').split(';').map(s=>s.trim().split(/=(.*)/s)).filter(x=>x[0]&&x[1]!==undefined).map(([k,v])=>[k,v]));
const cookie = (k,v,age) => k+'='+v+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+age;
const configured = () => Boolean(env.STN_ORIGIN && secret()?.length>=32 && ids(env.STN_COORDINATOR_IDS).length);
const oauthConfigured = () => configured() && Boolean(env.STN_CLIENT_ID && env.STN_CLIENT_SECRET);
const storageConfigured = () => Boolean(env.STN_STORAGE_SECRET?.length>=32 && env.STN_STORAGE_CHANNEL_ID);
const loginCodes = new Map();
const codeDigest = code => crypto.createHash('sha256').update(code).digest('hex');
function pruneCodes(){for(const [k,v] of loginCodes)if(v.exp<=Date.now())loginCodes.delete(k);}
function createCode(user){
  pruneCodes();
  for(const [k,v] of loginCodes)if(v.id===user.id)loginCodes.delete(k);
  if(loginCodes.size>=1000)throw error(429,'Trop de demandes. Réessaie dans quelques minutes.');
  const code=crypto.randomBytes(16).toString('hex');
  loginCodes.set(codeDigest(code),{id:user.id,name:user.globalName||user.username,exp:Date.now()+5*60000});
  return code;
}
function sessionCookie(user){return cookie('stn_session',sign({id:user.id,name:user.name,exp:Date.now()+8*3600000}),28800);}

const json = (res,status,value) => {res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));};
const redirect = (res,url,ck) => {res.writeHead(302,{Location:url,'Cache-Control':'no-store',...(ck?{'Set-Cookie':ck}:{})});res.end();};
async function body(req){let s='';for await(const chunk of req){s+=chunk;if(s.length>20000)throw error(413,'Requête trop grande');}try{return JSON.parse(s||'{}');}catch{throw error(400,'JSON invalide');}}
const categoryChannelId = key => env['STN_'+key.toUpperCase()+'_CHANNEL_ID'];
async function categoryGuildId(client,key){
  const channelId=categoryChannelId(key);
  if(channelId){
    const channel=await client.channels.fetch(channelId).catch(()=>null);
    if(!channel?.guildId||!channel?.isTextBased()||!channel.send)return null;
    const configuredGuild=env['STN_'+key.toUpperCase()+'_GUILD_ID'];
    return !configuredGuild||configuredGuild===channel.guildId?channel.guildId:null;
  }
  return env['STN_'+key.toUpperCase()+'_GUILD_ID']||null;
}
async function access(client,userId){
  if(ids(env.STN_COORDINATOR_IDS).includes(userId))return {admin:true,categories};
  const allowed=[];
  for(const key of categories){
    const roles=ids(env['STN_'+key.toUpperCase()+'_ROLE_IDS']);
    if(!roles.length)continue;
    const guildId=await categoryGuildId(client,key);if(!guildId)continue;
    const guild=await client.guilds.fetch(guildId).catch(()=>null);
    const member=await guild?.members.fetch({user:userId,force:true}).catch(()=>null);
    if(member && roles.some(role=>member.roles.cache.has(role)))allowed.push(key);
  }
  return {admin:false,categories:allowed};
}
const storageKey = () => crypto.createHash('sha256').update(env.STN_STORAGE_SECRET).digest();
function seal(state){
  const iv=crypto.randomBytes(12); const cipher=crypto.createCipheriv('aes-256-gcm',storageKey(),iv);
  const bytes=Buffer.concat([cipher.update(JSON.stringify(state),'utf8'),cipher.final()]);
  return Buffer.from(JSON.stringify({version:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:bytes.toString('base64')}));
}
function unseal(payload){
  if(payload.version!==1)throw error(503,'Version du stockage STN invalide.');
  try{const cipher=crypto.createDecipheriv('aes-256-gcm',storageKey(),Buffer.from(payload.iv,'base64'));
    cipher.setAuthTag(Buffer.from(payload.tag,'base64'));
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(payload.data,'base64')),cipher.final()]).toString('utf8'));
  }catch{throw error(503,'Impossible de déchiffrer le stockage STN.');}
}
async function storage(client){
  if(!storageConfigured())throw error(503,'Le salon privé de stockage STN doit être configuré.');
  const c=await client.channels.fetch(env.STN_STORAGE_CHANNEL_ID).catch(()=>null);
  if(!c?.isTextBased()||!c.guild||!c.messages||!c.send)throw error(503,'Salon de stockage STN introuvable.');
  if(c.permissionsFor(c.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel))throw error(503,'Le salon de stockage doit être privé.');
  const messages=await c.messages.fetch({limit:100});
  const m=messages.find(x=>x.author.id===client.user.id&&x.content===marker);
  if(!m)return {c,m:null,state:empty()};
  const a=m.attachments.first();if(!a)throw error(503,'Stockage STN incomplet.');
  const response=await fetch(a.url,{signal:AbortSignal.timeout(10000)});if(!response.ok)throw error(503,'Stockage STN indisponible.');
  const state=unseal(await response.json());if(!Array.isArray(state.records)||!Array.isArray(state.history))throw error(503,'Stockage STN invalide.');
  return {c,m,state};
}
async function persist(store){
  const payload={content:marker,files:[{attachment:seal(store.state),name:'coordination-stn.enc.json'}],allowedMentions:{parse:[]}};
  if(store.m)await store.m.edit({...payload,attachments:[]});else await store.c.send(payload);
}
function embedFor(state,category){
  const rows=state.records.filter(r=>r.category===category);let embeds=[];
  const esc=s=>s.replace(/[\\*_~`|>]/g,'\\$&').replace(/@/g,'＠');
  const chunks=[];let current='';
  const statusIcons={disponible:'🟢',attente:'🟠',repris:'🔴'};
  function append(lines){for(const line of lines){if(current.length+line.length>3500){chunks.push(current);current='';}current+=(current?'\n':'')+line;}current+='\n';}
  if(category==='legal'){
    append(['🟢 Disponible · 🟠 En attente · 🔴 Repris']);
    const ordered=[...new Set([...businessTypes.filter(t=>t!=='Autres'),...rows.map(typeOf).filter(t=>t!=='Autres'),'Autres'])];
    for(const type of ordered){
      const list=rows.filter(r=>typeOf(r)===type);if(!list.length)continue;
      append(['**'+esc(type)+' ('+list.length+')**',...list.sort((a,b)=>statuses.indexOf(a.status)-statuses.indexOf(b.status)||a.name.localeCompare(b.name,'fr')).map(r=>statusIcons[r.status]+' '+esc(r.name))]);
    }
    if(!rows.length)append(['Aucune entreprise enregistrée.']);
  }else{
    append(['🟢 Disponible · 🟠 En attente · 🔴 Repris']);
    for(const type of [...groupTypes,'À classer']){
      const list=rows.filter(r=>groupTypeOf(r)===type);if(!list.length)continue;
      append(['**'+esc(type)+' ('+list.length+')**',...list.sort((a,b)=>statuses.indexOf(a.status)-statuses.indexOf(b.status)||a.name.localeCompare(b.name,'fr')).map(r=>statusIcons[r.status]+' '+esc(r.name))]);
    }
    if(!rows.length)append(['Aucun groupe enregistré.']);
  }
  if(current)chunks.push(current);
  for(let i=0;i<chunks.length;i++)embeds.push(new EmbedBuilder().setColor(0x407BFF).setTitle(labels[category]+' à reprendre'+(i?' · suite':'')).setDescription(chunks[i]).setFooter({text:'STN • Coordination'}).setTimestamp());
  if(embeds.reduce((sum,e)=>sum+e.data.description.length+e.data.title.length+40,0)>5900||embeds.length>10)throw error(400,'Liste trop longue pour un embed Discord.');
  return {embeds,allowedMentions:{parse:[]}};
}
async function sync(client,state,category){
  const target=state.targets[category];if(!target)return 'non configuré';
  try{
    const configuredChannel=categoryChannelId(category);if(configuredChannel&&target.channel!==configuredChannel)throw Error('Salon incorrect');
    const ch=await client.channels.fetch(target.channel);if(ch.guildId!==await categoryGuildId(client,category))throw Error('Serveur incorrect');
    const m=await ch.messages.fetch(target.message);if(m.author.id!==client.user.id)throw Error('Message incorrect');
    await m.edit(embedFor(state,category));return 'synchronisé';
  }catch{return 'échec — relancer la synchronisation';}
}
function recordLog(state,user,category,action,name){state.history.unshift({id:crypto.randomUUID(),date:new Date().toISOString(),actor:user.name,actorId:user.id,category,action,name});state.history=state.history.slice(0,500);}
function view(state,a,user){return {user:{...user,...a},records:state.records.filter(r=>a.categories.includes(r.category)),history:state.history.filter(r=>a.admin||a.categories.includes(r.category)),targets:Object.fromEntries(Object.entries(state.targets).filter(([k])=>a.categories.includes(k))),coordination:a.admin?state.coordination:''};}
async function route(client,req,res){
  try{
    const url=new URL(req.url,'http://localhost');const path=url.pathname;
    if(path==='/stn/status')return json(res,200,{configured:configured(),online:client.isReady(),oauth:oauthConfigured(),storage:storageConfigured()});
    if(!configured()||!client.isReady())throw error(503,'Connexion Discord en cours de configuration.');
    const origin=env.STN_ORIGIN.replace(/\/$/,'');
    if(path==='/stn/login'&&req.method==='GET'){
      if(!oauthConfigured())return redirect(res,origin+'/?login=code');
      const state=crypto.randomBytes(24).toString('base64url');const p=new URLSearchParams({client_id:env.STN_CLIENT_ID,response_type:'code',redirect_uri:origin+'/stn/callback',scope:'identify',state});
      return redirect(res,'https://discord.com/oauth2/authorize?'+p,cookie('stn_oauth',sign({state,exp:Date.now()+600000}),600));
    }
    if(path==='/stn/callback'&&req.method==='GET'){
      if(!oauthConfigured())throw error(503,'OAuth Discord non configuré. Utilise /connexion.');
      const c=verify(cookies(req).stn_oauth||'');if(!c||!eq(c.state,url.searchParams.get('state'))||!url.searchParams.get('code'))throw error(403,'Connexion invalide. Relance la connexion.');
      const tokenRes=await fetch('https://discord.com/api/v10/oauth2/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:env.STN_CLIENT_ID,client_secret:env.STN_CLIENT_SECRET,grant_type:'authorization_code',code:url.searchParams.get('code'),redirect_uri:origin+'/stn/callback'}),signal:AbortSignal.timeout(10000)});
      if(!tokenRes.ok)throw error(403,'Discord a refusé la connexion.');
      const token=await tokenRes.json();const me=await fetch('https://discord.com/api/v10/users/@me',{headers:{Authorization:'Bearer '+token.access_token},signal:AbortSignal.timeout(10000)});
      if(!me.ok)throw error(403,'Identité Discord indisponible.');
      const u=await me.json();const a=await access(client,u.id);
      if(!a.categories.length)return redirect(res,origin+'/?error=access',cookie('stn_oauth','',0));
      return redirect(res,origin+'/',[cookie('stn_oauth','',0),cookie('stn_session',sign({id:u.id,name:u.global_name||u.username,exp:Date.now()+8*3600000}),28800)]);
    }
    if(req.method!=='GET'&&req.headers.origin!==origin)throw error(403,'Origine non autorisée.');
    if(path==='/stn/code'&&req.method==='POST'){
      const input=await body(req);
      const code=typeof input.code==='string'?input.code.trim().toLowerCase():'';
      if(!/^[a-f0-9]{32}$/.test(code))throw error(400,'Code invalide. Utilise /connexion sur Discord.');
      pruneCodes(); const key=codeDigest(code);const pending=loginCodes.get(key);
      if(!pending)throw error(401,'Code expiré, invalide ou déjà utilisé. Relance /connexion.');
      // Consume before any async work; simultaneous requests cannot reuse the same code.
      loginCodes.delete(key);
      const a=await access(client,pending.id);
      if(!a.categories.length)throw error(403,'Aucun accès STN.');
      res.setHeader('Set-Cookie',sessionCookie(pending));
      return json(res,200,{ok:true});
    }
    if(path==='/stn/logout'&&req.method==='POST'){res.setHeader('Set-Cookie',cookie('stn_session','',0));return json(res,200,{ok:true});}
    const user=verify(cookies(req).stn_session||'');if(!user)throw error(401,'Connexion requise.');
    const a=await access(client,user.id);if(!a.categories.length)throw error(403,'Aucun accès STN.');
    if(path==='/stn/data'&&req.method==='GET'){
      if(!storageConfigured())return json(res,200,{...view(empty(),a,user),setupRequired:true,setupMessage:'Salon privé de stockage non configuré.'});
      try{return json(res,200,await exclusive(async()=>view((await storage(client)).state,a,user)));}
      catch(e){return json(res,200,{...view(empty(),a,user),setupRequired:true,setupMessage:e.status?e.message:'Stockage inaccessible. Vérifie les permissions du bot.'});}
    }
    if(path==='/stn/action'&&req.method==='POST'){
      const b=await body(req);
      return json(res,200,await exclusive(async()=>{
        const store=await storage(client);const state=store.state;const category=b.category;
        if(b.action==='coordination'){if(!a.admin)throw error(403,'Réservé aux coordinateurs.');state.coordination=max(b.notes,5000);recordLog(state,user,'coordination','Notes modifiées','Coordination');await persist(store);return view(state,a,user);}
        if(!a.categories.includes(category))throw error(403,'Accès à cette catégorie refusé.');
        const old=state.records.find(r=>r.id===b.id&&r.category===category);
        if(b.action==='sync'){return {...view(state,a,user),sync:await sync(client,state,category)};}
        if(b.action==='delete'){if(!a.admin)throw error(403,'Suppression réservée aux coordinateurs.');if(!old)throw error(404,'Élément introuvable.');state.records=state.records.filter(r=>r.id!==old.id);recordLog(state,user,category,'Suppression',old.name);}
        else if(b.action==='save'){
          if(b.id&&!old)throw error(404,'Élément introuvable.');const name=max(b.name,100);if(!name||!statuses.includes(b.status))throw error(400,'Nom ou statut invalide.');
          const discordId=max(b.discordId,20);if(discordId&&!validId(discordId))throw error(400,'Identifiant Discord invalide.');
          if(!old&&state.records.length>=100)throw error(400,'Limite de 100 éléments atteinte.');
          if(state.records.some(r=>r.category===category&&r.id!==old?.id&&r.name.toLowerCase()===name.toLowerCase()))throw error(400,'Ce nom existe déjà.');
          const r={id:old?.id||crypto.randomUUID(),category,name,...(category==='legal'?{businessType:normalizedType(b.businessType??old?.businessType,state.records)}:{groupType:normalizedGroupType(b.groupType??old?.groupType)}),status:b.status,owner:max(b.owner,100),manager:max(b.manager,100),discordId,notes:max(b.notes,2000),updatedAt:new Date().toISOString(),updatedBy:user.name};
          if(old)state.records[state.records.indexOf(old)]=r;else state.records.push(r);
          recordLog(state,user,category,old?'Modification ('+labels[r.status]+')':'Ajout',name);
        }else throw error(400,'Action inconnue.');
        embedFor(state,category);await persist(store);return {...view(state,a,user),sync:await sync(client,state,category)};
      }));
    }
    throw error(404,'Route inconnue.');
  }catch(e){if(!res.headersSent)json(res,e.status||500,{error:e.status?e.message:'Erreur interne STN. Réessaie.'});if(!e.status)console.error('[STN]',e.message);}
}
async function handle(client,i){
  if(!i.isChatInputCommand()||(!categories.includes(i.commandName)&&i.commandName!=='connexion'))return false;
  const category=i.commandName;
  await i.deferReply({ephemeral:true});
  try{
    if(!configured())throw error(503,'La coordination STN doit encore être configurée.');
    if(category==='connexion'){
      const a=await access(client,i.user.id);
      if(!a.categories.length)throw error(403,'Ton compte n’a pas accès à Coordination STN.');
      const code=createCode(i.user);
      await i.editReply({content:'🔐 **Connexion à Coordination STN**\nCopie ce code dans https://coordinationstn.vercel.app. Valable 5 minutes, une seule utilisation. Ne partage jamais ce code avec quelqu’un.\n`'+code+'`',allowedMentions:{parse:[]}});
      return true;
    }
    if(!storageConfigured())throw error(503,'Le salon privé de stockage STN doit être configuré.');
    const configuredChannel=categoryChannelId(category);
    if(configuredChannel&&i.channelId!==configuredChannel)throw error(403,'Utilise cette commande dans le salon STN prévu : <#'+configuredChannel+'>.');
    if(i.guildId!==await categoryGuildId(client,category))throw error(403,'Cette commande est réservée au Discord STN correspondant.');
    const a=await access(client,i.user.id);
    if(!a.categories.includes(category))throw error(403,'Accès réservé au staff autorisé.');
    if(!i.channel?.send||i.channel.id===env.STN_STORAGE_CHANNEL_ID)throw error(400,'Choisis un salon de publication différent.');
    const message=await exclusive(async()=>{
      const store=await storage(client);
      const old=store.state.targets[category];
      if(old&&(!configuredChannel||old.channel===configuredChannel)){
        const previous=await client.channels.fetch(old.channel).catch(()=>null);
        const msg=await previous?.messages?.fetch(old.message).catch(()=>null);
        if(msg&&msg.author.id===client.user.id){
          if(old.channel===i.channel.id){await msg.edit(embedFor(store.state,category));return 'Embed STN synchronisé.';}
          throw error(400,'Un embed existe déjà dans un autre salon.');
        }
      }
      const sent=await i.channel.send(embedFor(store.state,category));
      store.state.targets[category]={channel:sent.channelId,message:sent.id};
      recordLog(store.state,{id:i.user.id,name:i.user.username},category,'Publication embed',labels[category]);
      try{await persist(store);}catch(e){await sent.delete().catch(()=>{});throw e;}
      return 'Embed STN publié. Il sera actualisé automatiquement.';
    });
    await i.editReply({content:message});
  }catch(e){await i.editReply({content:e.status?e.message:'Publication impossible. Vérifie les permissions du bot.'}).catch(()=>{});}
  return true;
}
async function checkStorage(client){
  if(!storageConfigured())return console.log('[STN] Salon de stockage non configuré.');
  try{await exclusive(async()=>{const store=await storage(client);console.log('[STN] Salon de stockage privé accessible.');for(const key of categories){if(store.state.targets[key])console.log('[STN] Embed '+key+' : '+await sync(client,store.state,key));}});}
  catch(e){console.warn('[STN] Stockage indisponible :',e.status?e.message:'permissions du bot à vérifier.');}
  for(const key of categories){
    const target=categoryChannelId(key);if(!target)continue;
    try{
      const ch=await client.channels.fetch(target);
      const perms=ch?.permissionsFor?.(client.user);
      const guildId=await categoryGuildId(client,key);
      const canPublish=Boolean(perms?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.EmbedLinks]));
      console.log('[STN] Salon '+key+' : '+(guildId?'accessible, serveur '+guildId:'inaccessible')+' ; publication '+(canPublish?'autorisée':'à vérifier'));
    }catch{console.warn('[STN] Salon '+key+' inaccessible.');}
  }
}
module.exports={handle,route,checkStorage};


