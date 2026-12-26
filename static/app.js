(() => {
  "use strict";

  const SECTORS = [100,150,200,250,300,"БАНКРОТ",350,400,450,500,550,600,"+",650,700,750,800,900,1000,1500,2000];
  const palette = ["#c59b4e","#5c7890","#b66e66","#709174","#8d78a1","#4b637d","#b1864c","#4e8581","#b87486","#58749b","#858f59","#ad704b","#568b68","#7d76a0","#b39a5a","#4f8192","#a95f68","#63836c","#a67c54","#80658e","#5a8581"];
  const SFX = {
    correct: "/static/sounds/pole_letter_correct.mp3",
    wrong: "/static/sounds/pole_letter_wrong.mp3",
    winner: "/static/sounds/winner-of-tour.mp3",
    spin: "/static/sounds/baraban_1995_hq.mp3",
  };
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let roomCode = (params.get("room") || "").toUpperCase();
  let hostToken = params.get("host") || "";
  let playerId = "";
  let playerToken = "";
  let playerName = "";
  let state = null;
  let selectedPlayerId = "";
  let socket = null;
  let reconnectTimer = null;
  let animationFrame = 0;
  let currentSpinId = "";
  let roundSplashTimer = null;
  let wheelReady = false;
  let lastResolvedResultId = "";
  let lastWinnerKey = "";
  let winnerDismissed = false;
  let firstState = true;
  let serverClockOffset = 0;
  let audioEnabled = localStorage.getItem("pc-sound") !== "off";
  let audioContext = null;
  const soundPlayers = new Map();
  let activeSounds = new Set();
  let spinSound = null;
  let toastTimer;
  const localKey = (suffix) => `pole-chudes:${roomCode}:${suffix}`;

  function show(view) {
    ["homeView","joinView","gameView"].forEach((id) => $(id).classList.toggle("hidden", id !== view));
  }
  function toast(message) {
    const node = $("toast");
    node.textContent = message;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove("show"), 2800);
  }
  async function api(url, options = {}) {
    const headers = {"Content-Type":"application/json", ...(options.headers || {})};
    if (hostToken) headers.Authorization = `Bearer ${hostToken}`;
    const response = await fetch(url, {...options, headers});
    if (!response.ok) {
      let message = await response.text();
      try { message = JSON.parse(message).message || message; } catch {}
      throw new Error(message || `Ошибка сервера (${response.status})`);
    }
    return response.json();
  }
  function initAudio() {
    if (!audioContext) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (AudioContext) audioContext = new AudioContext();
    }
    if (audioContext?.state === "suspended") audioContext.resume();
  }
  function tone(frequency, duration = .09, type = "sine", volume = .045, endFrequency = null) {
    if (!audioEnabled) return;
    initAudio();
    if (!audioContext) return;
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, audioContext.currentTime);
    if (endFrequency) oscillator.frequency.exponentialRampToValueAtTime(endFrequency, audioContext.currentTime + duration);
    gain.gain.setValueAtTime(volume, audioContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(.001, audioContext.currentTime + duration);
    oscillator.connect(gain); gain.connect(audioContext.destination);
    oscillator.start(); oscillator.stop(audioContext.currentTime + duration);
  }
  function getSoundPlayer(name) {
    let audio=soundPlayers.get(name);
    if(!audio){
      audio=new Audio(SFX[name]);
      audio.preload="auto";
      audio.volume=.82;
      audio.addEventListener("ended",()=>{activeSounds.delete(audio);if(spinSound===audio)spinSound=null;});
      soundPlayers.set(name,audio);
    }
    return audio;
  }
  function primeSfx() {
    if(!audioEnabled||!window.Audio)return;
    for(const name of Object.keys(SFX)){
      const audio=getSoundPlayer(name);
      if(audio.dataset.unlocked==="1")continue;
      audio.muted=true;audio.volume=0;audio.currentTime=0;
      const started=audio.play();
      if(started?.then)started.then(()=>{
        audio.pause();audio.currentTime=0;audio.muted=false;audio.volume=.82;audio.dataset.unlocked="1";
      }).catch(()=>{audio.muted=false;audio.volume=.82;});
    }
  }
  function playSfx(name, loop=false) {
    if(!audioEnabled||!window.Audio||!SFX[name])return null;
    if(name==="spin"&&spinSound)stopSpinSfx();
    const audio=getSoundPlayer(name);
    audio.pause();audio.currentTime=0;audio.muted=false;audio.volume=.82;audio.loop=loop;
    activeSounds.add(audio);
    if(loop)spinSound=audio;
    const started=audio.play();
    if(started?.catch)started.catch(()=>{
      activeSounds.delete(audio);
      if(spinSound===audio)spinSound=null;
      if(name==="wrong")tone(300,.16,"triangle",.04,220);
      else if(name==="correct")tone(740,.2,"sine",.06,1100);
      else if(name==="winner")[523,659,784,1047,1319].forEach((frequency,index)=>setTimeout(()=>tone(frequency,.48,"triangle",.075),index*180));
      else if(name==="spin")tone(180,1.1,"sawtooth",.018,520);
    });
    return audio;
  }
  function stopSpinSfx() {
    if(!spinSound)return;
    spinSound.pause();spinSound.currentTime=0;activeSounds.delete(spinSound);spinSound=null;
  }
  function stopAllSfx() {
    for(const audio of activeSounds){audio.pause();audio.currentTime=0;}
    activeSounds.clear();spinSound=null;
  }
  function updateSoundButton() {
    $("soundToggle").innerHTML = '<svg class="settings-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M19.14 12.94a7.5 7.5 0 0 0 0-1.88l2.03-1.58-1.92-3.32-2.39.96a7.3 7.3 0 0 0-1.63-.94L14.87 3h-3.84l-.36 2.55a7.3 7.3 0 0 0-1.63.94l-2.39-.96-1.92 3.32 2.03 1.58a7.5 7.5 0 0 0 0 1.88l-2.03 1.58 1.92 3.32 2.39-.96a7.3 7.3 0 0 0 1.63.94L11.03 20h3.84l.36-2.55a7.3 7.3 0 0 0 1.63-.94l2.39.96 1.92-3.32z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
    $("soundToggle").setAttribute("aria-label", "Настройки");
    const setting=$("soundSetting");
    if(setting)setting.textContent=`Звук: ${audioEnabled ? "включён" : "выключен"}`;
  }
  function applyTheme(theme) {
    const newYear=theme==="new-year";
    document.body.classList.toggle("theme-new-year",newYear);
    $("holidayGarland").classList.toggle("hidden",!newYear);
    $("snowfall").classList.toggle("hidden",!newYear);
    $("themeSelect").value=newYear?"new-year":"classic";
    if(newYear&&!$("holidayGarland").querySelector(".garland-light")){
      const garland=$("holidayGarland");
      const colors=["#ff5d68","#ffd166","#63e2b2","#7da7ff","#fff2b0"];
      for(let i=0;i<16;i++){
        const bulb=document.createElement("i");
        bulb.className="garland-light";
        bulb.style.left=`${(i/15)*100}%`;
        bulb.style.top=`${21+(i%2)*10}px`;
        bulb.style.setProperty("--bulb-color",colors[i%colors.length]);
        bulb.style.animationDelay=`${(i%5)*.19}s`;
        garland.append(bulb);
      }
    }
    if(newYear&&!$("snowfall").querySelector(".snowflake")){
      const snow=$("snowfall");
      for(let i=0;i<18;i++){
        const flake=document.createElement("i");
        flake.className="snowflake";
        flake.textContent="❄";
        flake.style.left=`${(i*37)%100}%`;
        flake.style.setProperty("--duration",`${9+(i%7)*1.7}s`);
        flake.style.setProperty("--delay",`${-(i%9)*1.8}s`);
        flake.style.setProperty("--drift",`${(i%2?1:-1)*(16+(i%5)*8)}px`);
        snow.append(flake);
      }
    }
  }
  function drawWheel() {
    const canvas = $("wheelCanvas");
    const box = canvas.getBoundingClientRect();
    if (!box.width) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = Math.round(box.width * dpr);
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext("2d");
    const center = size / 2, radius = size / 2;
    const slice = Math.PI * 2 / SECTORS.length;
    ctx.clearRect(0,0,size,size);
    SECTORS.forEach((value, i) => {
      const start = -Math.PI / 2 + i * slice;
      const end = start + slice;
      ctx.beginPath(); ctx.moveTo(center,center); ctx.arc(center,center,radius-1,start,end); ctx.closePath();
      const isBankrupt = value === "БАНКРОТ";
      ctx.fillStyle = isBankrupt ? "#11131b" : palette[i]; ctx.fill();
      ctx.strokeStyle = "rgba(255,225,164,.72)"; ctx.lineWidth = Math.max(1, dpr * 1.05); ctx.stroke();
      const angle = start + slice / 2;
      ctx.save(); ctx.translate(center,center); ctx.rotate(angle);
      ctx.textAlign = "right"; ctx.textBaseline = "middle";
      ctx.fillStyle = isBankrupt ? "#fff" : "#101d34";
      const cssFontSize = isBankrupt ? 9 : value === "+" ? 20 : Math.max(12, Math.min(17, box.width * .037));
      ctx.font = `900 ${cssFontSize * dpr}px Manrope, sans-serif`;
      ctx.fillStyle = isBankrupt ? "#fff" : "#fff8e8";
      ctx.shadowColor = "rgba(0,0,0,.75)";
      ctx.shadowBlur = dpr * 1.5;
      ctx.shadowOffsetY = dpr;
      ctx.fillText(String(value), radius * .86, 0);
      ctx.restore();
    });
    ctx.beginPath();ctx.arc(center,center,radius*.965,0,Math.PI*2);
    ctx.strokeStyle="#f2d18a";ctx.lineWidth=2*dpr;ctx.stroke();
    ctx.beginPath();ctx.arc(center,center,radius*.58,0,Math.PI*2);
    ctx.strokeStyle="rgba(255,222,157,.42)";ctx.lineWidth=1.15*dpr;ctx.stroke();
    for(let i=0;i<SECTORS.length;i++){
      const angle=-Math.PI/2+i*slice;
      const x=center+Math.cos(angle)*radius*.945;
      const y=center+Math.sin(angle)*radius*.945;
      ctx.beginPath();ctx.arc(x,y,2.1*dpr,0,Math.PI*2);
      ctx.fillStyle="#f5d894";ctx.fill();
      ctx.strokeStyle="#463820";ctx.lineWidth=.8*dpr;ctx.stroke();
    }
    const gradient = ctx.createRadialGradient(center,center,0,center,center,radius*.98);
    gradient.addColorStop(.08,"rgba(255,247,222,.10)");
    gradient.addColorStop(.72,"rgba(255,255,255,0)");
    gradient.addColorStop(1,"rgba(3,9,24,.24)");
    ctx.fillStyle = gradient; ctx.fillRect(0,0,size,size);
    wheelReady = true;
  }
  function easeInOutCubic(t) { return t < .5 ? 4*t*t*t : 1 - Math.pow(-2*t + 2, 3)/2; }
  function serverNow() { return Date.now() + serverClockOffset; }
  function angleAt(spin, time) {
    const progress = Math.max(0, Math.min(1, (time - spin.started_at) / spin.duration));
    return spin.from_rotation + (spin.target_rotation - spin.from_rotation) * easeInOutCubic(progress);
  }
  function animateSpin(spin) {
    cancelAnimationFrame(animationFrame);
    currentSpinId = spin.id;
    const wheel = $("wheel");
    const begin = () => {
      const tickStep = 360 / SECTORS.length;
      let ticked = Math.floor(angleAt(spin, serverNow()) / tickStep);
      const frame = () => {
        const now = serverNow();
        const angle = angleAt(spin, now);
        wheel.style.transform = `rotate(${angle}deg)`;
        const currentTick = Math.floor(angle / tickStep);
        if (currentTick !== ticked) {
          // A single short click is enough even if a background tab skipped frames.
          tone(650, .035, "triangle", .025);
          ticked = currentTick;
        }
        if (now < spin.started_at + spin.duration) animationFrame = requestAnimationFrame(frame);
        else {wheel.style.transform = `rotate(${spin.target_rotation}deg)`;stopSpinSfx();}
      };
      animationFrame = requestAnimationFrame(frame);
    };
    const wait = spin.started_at - serverNow();
    wheel.style.transform = `rotate(${angleAt(spin, Math.max(serverNow(), spin.started_at))}deg)`;
    if (wait > 0) setTimeout(begin, wait); else begin();
    playSfx("spin",true);
  }
  function confetti(count=65,zIndex=9) {
    const colors = ["#ffd166","#55d6be","#e85d75","#7da7ff","#fff2b0"];
    for (let i=0;i<count;i++) {
      const piece = document.createElement("i");
      piece.style.cssText = `position:fixed;z-index:${zIndex};top:-12px;left:${Math.random()*100}vw;width:${5+Math.random()*6}px;height:${8+Math.random()*8}px;background:${colors[i%colors.length]};border-radius:2px;pointer-events:none;animation:confetti-fall ${2.4+Math.random()*2}s linear forwards;--drift:${Math.random()*180-90}px`;
      document.body.appendChild(piece);
      setTimeout(() => piece.remove(), 4800);
    }
  }
  function celebrate(result) {
    const chestAward=result.correct&&result.chests_awarded===3;
    if(chestAward){
      confetti(85);
      [587,740,880].forEach((frequency,index)=>setTimeout(()=>tone(frequency,.25,"triangle",.06),index*120));
    }
    if (!result.correct) {
      playSfx("wrong");
      toast("Неверно — баллы не изменились, ход переходит дальше");
    } else if (result.sector === "БАНКРОТ") {
      $("bankruptFlash").classList.remove("hidden");
      setTimeout(() => $("bankruptFlash").classList.add("hidden"), 2300);
      tone(280,.5,"sawtooth",.08,65);
      if(!chestAward)toast(`БАНКРОТ! ${result.player_name} теряет все очки!`);
    } else {
      playSfx("correct");
      if (Number(result.delta) >= 1000) { confetti(); tone(880,.3,"triangle",.06,1450); }
      if(!chestAward)toast(`${result.player_name} — ${result.sector === "+" ? "+500 очков" : `+${result.delta} очков`}`);
    }
  }
  function celebrateWinner(winners) {
    confetti(180,30);
    playSfx("winner");
  }
  function showRoundSplash(roundNumber) {
    const splash=$("roundSplash");
    $("roundSplashNumber").textContent=String(roundNumber);
    splash.classList.add("hidden");
    void splash.offsetWidth;
    splash.classList.remove("hidden");
    clearTimeout(roundSplashTimer);
    roundSplashTimer=setTimeout(()=>splash.classList.add("hidden"),2900);
  }
  function playerById(id) { return state?.players.find((player) => player.id === id); }
  function renderScores() {
    const list = $("scoreList");
    list.replaceChildren();
    $("playerCount").textContent = state.players.length;
    $("emptyScores").classList.toggle("hidden", state.players.length > 0);
    const sorted = [...state.players].sort((a,b) => state.players.indexOf(a) - state.players.indexOf(b));
    sorted.forEach((player,index) => {
      const row = document.createElement("li");
      row.className = `score-row${player.id === state.current_player_id && state.status === "playing" ? " active" : ""}${player.id===selectedPlayerId&&hostToken?" selected":""}`;
      const rank = document.createElement("span"); rank.className="player-rank"; rank.textContent=String(index+1).padStart(2,"0");
      const name = document.createElement(hostToken?"button":"span");
      name.className=hostToken?"player-name player-select":"player-name";
      name.textContent=player.name;
      if(hostToken){
        name.type="button";
        name.setAttribute("aria-label",`Выбрать игрока ${player.name}`);
        name.addEventListener("click",()=>{selectedPlayerId=player.id;renderScores();renderHost();});
      }
      const score = document.createElement("span"); score.className="player-score"; score.textContent=Number(player.score).toLocaleString("ru-RU");
      row.append(rank,name,score);
      if (player.id === state.current_player_id && state.status === "playing") { const marker=document.createElement("span");marker.className="active-mark";marker.textContent="ХОД";row.append(marker); }
      list.append(row);
    });
  }
  function renderHost() {
    $("hostPanel").classList.toggle("hidden", !hostToken);
    $("themeSettingGroup").classList.toggle("hidden",!hostToken);
    $("hostLobbyActions").classList.toggle("hidden", !hostToken || state.status!=="lobby");
    $("hostAnswerActions").classList.toggle("hidden", !hostToken);
    $("wordGuessed").classList.toggle("hidden",!hostToken||state.status!=="playing");
    $("wordGuessed").disabled=!!state.spin||!!state.pending_answer;
    if (!hostToken) return;
    $("hostRoomCode").textContent=roomCode;
    if(selectedPlayerId&&!playerById(selectedPlayerId))selectedPlayerId="";
    const selected=selectedPlayerId?playerById(selectedPlayerId):null;
    $("selectedPlayerName").textContent=selected?`Выбран игрок: ${selected.name}`:"Нажмите на имя игрока в таблице счёта";
    $("chooseTurn").disabled=!selected||!!state.spin||!!state.pending_answer;
    $("removePlayer").disabled=!selected||!!state.spin||!!state.pending_answer;
    $("newGame").disabled=!!state.spin||!!state.pending_answer;
    const history=$("historyList"); history.replaceChildren();
    $("emptyHistory").classList.toggle("hidden",state.history.length>0);
    state.history.slice(0,8).forEach((item)=>{
      const li=document.createElement("li");li.className="history-item";
      const text=document.createElement("span");text.textContent=`${item.player_name} — `;
      const result=document.createElement("b");result.textContent=!item.correct?"Неверно":item.sector==="+"?"+500":item.sector==="БАНКРОТ"?"БАНКРОТ":`+${item.sector}`;
      const time=document.createElement("span");time.className="history-time";time.textContent=new Date(item.at).toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"});
      li.append(text,result,time);history.append(li);
    });
    document.querySelectorAll("[data-answer]").forEach((button)=>button.disabled=!state.pending_answer);
  }
  function render() {
    if (!state) return;
    if (!wheelReady) drawWheel();
    document.title=`Поле чудес · ${roomCode}`;
    const compactHeader=window.matchMedia("(max-width: 520px)").matches;
    $("roomBadge").textContent=hostToken?(compactHeader?"ВЕДУЩИЙ":"ПУЛЬТ ВЕДУЩЕГО"):(compactHeader?"ИГРОК":"ЭКРАН ИГРОКА");
    $("roomBadge").classList.remove("hidden");
    $("roomFooterCode").textContent=roomCode;
    $("roomFooter").classList.toggle("hidden",!!hostToken);
    $("soundToggle").classList.remove("hidden");
    updateSoundButton();
    applyTheme(state.theme||"classic");
    const current=playerById(state.current_player_id);
    const next=playerById(state.next_player_id);
    $("roundLabel").textContent=`РАУНД ${state.round_number} / 3`;
    $("roundLabel").classList.toggle("hidden",state.status!=="playing");
    if(state.status==="lobby") $("stageMessage").textContent="Ожидаем начала игры";
    else if(state.status==="ended") $("stageMessage").textContent="";
    else if(state.spin) $("stageMessage").textContent=`Крутит барабан: ${state.spin.player_name}`;
    else if(state.pending_answer) $("stageMessage").textContent="Ведущий оценивает ответ";
    else $("stageMessage").textContent=current?`Сейчас ходит: ${current.name}`:"Ожидаем игроков в очереди";
    const ended=state.status==="ended";
    if(ended){clearTimeout(roundSplashTimer);$("roundSplash").classList.add("hidden");}
    $("stageHeading").classList.toggle("hidden",ended);
    $("wheelWrap").classList.toggle("hidden",ended);
    const winners=state.winners||[];
    $("winnerScreen").classList.toggle("hidden",!ended||!winners.length||winnerDismissed);
    $("winnerNames").textContent=winners.map(winner=>winner.name).join(" и ");
    $("winnerMessage").textContent=winners.length>1
      ? `Совместные победители · ${Number(winners[0].score).toLocaleString("ru-RU")} очков`
      : winners.length?`ПОБЕДА · ${Number(winners[0].score).toLocaleString("ru-RU")} ОЧКОВ`:"";
    $("turnText").textContent=state.status==="playing"?(state.spin?`${state.spin.player_name} крутит барабан${next?` · следующий: ${next.name}`:""}`:state.pending_answer?`Ответ игрока ${state.pending_answer.player_name} — ждём решения ведущего`:current?`Сейчас ходит: ${current.name}${next?` · следующий: ${next.name}`:""}`:"Ведущий формирует очередь"):state.status==="lobby"?"Ожидаем начала игры":state.status==="ended"?"Игра завершена":"Игра на паузе";
    $("turnLine").classList.toggle("hidden",ended);
    const canSpin=!!playerId&&state.status==="playing"&&!state.paused&&!state.spin&&!state.pending_answer&&state.current_player_id===playerId;
    $("spinButton").classList.toggle("hidden",!playerId||state.status!=="playing");
    $("spinButton").disabled=!canSpin;
    $("pausedNotice").classList.toggle("hidden",!state.paused);
    if(ended) $("resultBanner").classList.add("hidden");
    else if(state.pending_answer){
      $("resultBanner").textContent=state.pending_answer.sector==="+"
        ? "ПЛЮС! Игрок может открыть любую букву."
        : `Выпало: ${state.pending_answer.sector}`;
      $("resultBanner").classList.remove("hidden");
    } else if(state.last_result){
      const r=state.last_result;
      $("resultBanner").textContent=r.correct&&r.chests_awarded===3
        ? "Три шкатулки в студию!"
        : !r.correct?`${r.player_name} — неверно, очки не изменились`:r.sector==="БАНКРОТ"?`БАНКРОТ! ${r.player_name} теряет все очки!`:`${r.player_name} — ${r.sector==="+"?"+500 очков":`${r.sector} очков`}`;
      $("resultBanner").classList.remove("hidden");
    } else $("resultBanner").classList.add("hidden");
    if(state.spin&&state.spin.id!==currentSpinId) animateSpin(state.spin);
    else if(!state.spin&&state.wheel_rotation!==undefined){cancelAnimationFrame(animationFrame);stopSpinSfx();$("wheel").style.transform=`rotate(${state.wheel_rotation}deg)`;currentSpinId="";}
    renderScores();renderHost();
  }
  function onState(nextState) {
    const isInitial=firstState;
    const previousStatus=state?.status;
    const previousRound=state?.round_number;
    if(Number.isFinite(nextState.server_time))serverClockOffset=nextState.server_time-Date.now();
    state=nextState;
    if(state.status==="playing"&&(previousStatus!=="playing"||previousRound!==state.round_number))showRoundSplash(state.round_number);
    if(isInitial){firstState=false;}
    else if(state.last_result?.id&&state.last_result.resolved_at&&state.last_result.id!==lastResolvedResultId)celebrate(state.last_result);
    if(state.last_result?.resolved_at)lastResolvedResultId=state.last_result.id;
    if(state.status==="ended"&&state.winners?.length){
      const signature=`${state.winner_at}:${state.winners.map(winner=>winner.id).join(",")}`;
      if(signature!==lastWinnerKey){lastWinnerKey=signature;winnerDismissed=false;celebrateWinner(state.winners);}
    }else if(state.status!=="ended"){lastWinnerKey="";winnerDismissed=false;}
    render();
  }
  function connectSocket() {
    clearTimeout(reconnectTimer);
    if(!roomCode||(hostToken===""&&!playerId))return;
    const protocol=location.protocol==="https:"?"wss:":"ws:";
    socket=new WebSocket(`${protocol}//${location.host}/ws/${roomCode}`);
    socket.onopen=()=>socket.send(JSON.stringify(hostToken?{role:"host",token:hostToken}:{role:"player",player_token:playerToken}));
    socket.onmessage=(event)=>{try{const message=JSON.parse(event.data);if(message.type==="state")onState(message.state);}catch{}};
    socket.onclose=()=>{reconnectTimer=setTimeout(connectSocket,1800);};
    socket.onerror=()=>socket.close();
  }
  async function enterRoom(code) {
    roomCode=code.toUpperCase();
    if(!/^\d{4}$/.test(roomCode)&&!/^[A-Z0-9]{5}$/.test(roomCode))throw new Error("Введите четырёхзначный код комнаты");
    const room=await api(`/api/rooms/${roomCode}/state`);
    params.set("room",roomCode);history.replaceState(null,"",`/?${params.toString()}`);
    $("joinRoomCode").textContent=roomCode;
    show("joinView");
    const savedToken=localStorage.getItem(localKey("player_token"));
    const savedName=localStorage.getItem(localKey("name"));
    if(savedToken&&savedName){
      playerToken=savedToken;playerName=savedName;
      try{
        const result=await api(`/api/rooms/${roomCode}/join`,{method:"POST",body:JSON.stringify({name:playerName,player_token:playerToken})});
        playerId=result.player_id;playerToken=result.player_token;
        localStorage.setItem(localKey("player_token"),playerToken);
        state=result.state;show("gameView");if(state.status==="playing")showRoundSplash(state.round_number);render();connectSocket();
      }catch{localStorage.removeItem(localKey("player_token"));localStorage.removeItem(localKey("player"));localStorage.removeItem(localKey("name"));playerId="";playerToken="";}
    }
  }
  async function hostCommand(action, extra={}) {
    try { await api(`/api/rooms/${roomCode}/host`,{method:"POST",body:JSON.stringify({action,...extra})}); }
    catch(error){toast(error.message);}
  }
  function selectedPlayer() {
    if(!selectedPlayerId||!playerById(selectedPlayerId)){toast("Сначала нажмите на имя игрока в таблице счёта");return null;}
    return selectedPlayerId;
  }

  $("playerMode").addEventListener("click",()=>{$("playerEntry").classList.toggle("hidden");$("hostEntry").classList.add("hidden");$("homeError").classList.add("hidden");});
  $("hostMode").addEventListener("click",()=>{$("hostEntry").classList.toggle("hidden");$("playerEntry").classList.add("hidden");$("homeError").classList.add("hidden");});
  $("joinByCode").addEventListener("click",async()=>{try{await enterRoom($("roomCodeInput").value.trim());}catch(e){$("homeError").textContent=e.message;$("homeError").classList.remove("hidden");}});
  $("roomCodeInput").addEventListener("input",()=>{$("roomCodeInput").value=$("roomCodeInput").value.toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,5);});
  $("roomCodeInput").addEventListener("keydown",(e)=>{if(e.key==="Enter")$("joinByCode").click();});
  $("createRoom").addEventListener("click",async()=>{
    const button=$("createRoom");button.disabled=true;
    primeSfx();
    try{const response=await api("/api/rooms",{method:"POST",body:"{}"});localStorage.setItem(`pole-chudes:${response.code}:host`,response.host_token);location.href=`/?room=${response.code}&host=${encodeURIComponent(response.host_token)}`;}
    catch(e){$("homeError").textContent=e.message;$("homeError").classList.remove("hidden");button.disabled=false;}
  });
  $("joinForm").addEventListener("submit",async(event)=>{
    event.preventDefault();
    primeSfx();
    const name=$("playerName").value.trim();
    try{
      const savedToken=localStorage.getItem(localKey("player_token"));
      const result=await api(`/api/rooms/${roomCode}/join`,{method:"POST",body:JSON.stringify({name,player_token:savedToken||undefined})});
      playerId=result.player_id;playerToken=result.player_token;playerName=name;
      localStorage.setItem(localKey("player_token"),playerToken);localStorage.setItem(localKey("name"),name);
      state=result.state;show("gameView");if(state.status==="playing")showRoundSplash(state.round_number);render();connectSocket();
    }catch(error){$("joinError").textContent=error.message;$("joinError").classList.remove("hidden");}
  });
  $("spinButton").addEventListener("click",async()=>{
    if($("spinButton").disabled)return;
    primeSfx();
    $("spinButton").disabled=true;
    try{const result=await api(`/api/rooms/${roomCode}/spin`,{method:"POST",body:JSON.stringify({player_token:playerToken})});if(!state?.spin)animateSpin(result.spin);}
    catch(error){toast(error.message);}
  });
  $("soundToggle").addEventListener("click",()=>{
    primeSfx();
    $("settingsPanel").classList.toggle("hidden");
  });
  $("soundSetting").addEventListener("click",()=>{
    audioEnabled=!audioEnabled;localStorage.setItem("pc-sound",audioEnabled?"on":"off");if(!audioEnabled)stopAllSfx();updateSoundButton();if(audioEnabled){primeSfx();initAudio();tone(600,.08);}
  });
  $("themeSelect").addEventListener("change",()=>hostCommand("set_theme",{theme:$("themeSelect").value}));
  document.addEventListener("click",(event)=>{
    if(!event.target.closest(".top-actions"))$("settingsPanel").classList.add("hidden");
  });
  document.querySelectorAll("[data-answer]").forEach((button)=>button.addEventListener("click",()=>{
    hostCommand("answer",{correct:button.dataset.answer==="correct"});
  }));
  document.querySelectorAll("[data-host-action]").forEach((button)=>button.addEventListener("click",async()=>{
    const action=button.dataset.hostAction;
    if(action==="start"&&state.players.length===0){toast("Сначала дождитесь хотя бы одного игрока");return;}
     await hostCommand(action);
   }));
  $("chooseTurn").addEventListener("click",async()=>{const id=selectedPlayer();if(id)await hostCommand("set_turn",{player_id:id});});
  $("removePlayer").addEventListener("click",async()=>{const id=selectedPlayer();const p=id&&playerById(id);if(p&&confirm(`Удалить игрока ${p.name} из комнаты?`)){await hostCommand("remove_player",{player_id:id});selectedPlayerId="";}});
  $("wordGuessed").addEventListener("click",()=>hostCommand("next_round"));
  $("winnerBack").addEventListener("click",()=>{winnerDismissed=true;$("winnerScreen").classList.add("hidden");});
  $("newGame").addEventListener("click",async()=>{if(confirm("Начать новую игру? Все очки и история ходов будут сброшены."))await hostCommand("new_game");});
  window.addEventListener("resize",drawWheel);

  updateSoundButton();
  applyTheme("classic");
  drawWheel();
  if(roomCode){
    if(!hostToken)hostToken=localStorage.getItem(localKey("host"))||"";
    if(hostToken){
      localStorage.setItem(localKey("host"),hostToken);
      history.replaceState(null,"",`/?room=${roomCode}`);
      $("joinRoomCode").textContent=roomCode;show("gameView");
      api(`/api/rooms/${roomCode}/host-check`).then(()=>api(`/api/rooms/${roomCode}/state`)).then((fresh)=>{state=fresh;firstState=false;lastResolvedResultId=fresh.last_result?.resolved_at?fresh.last_result.id:"";if(fresh.status==="playing")showRoundSplash(fresh.round_number);render();connectSocket();}).catch(()=>{show("homeView");$("homeError").textContent="Не удалось открыть кабинет ведущего";$("homeError").classList.remove("hidden");});
    }else{
      enterRoom(roomCode).catch((e)=>{show("homeView");$("homeError").textContent=e.message;$("homeError").classList.remove("hidden");});
    }
  }else show("homeView");
})();
