import React, { useState, useEffect, useRef } from 'react';
import { 
  Send, Paperclip, BookOpen, RefreshCw, CheckCircle2, 
  Menu, X, Plus, Download, Save, Sparkles, Volume2, 
  Lightbulb, ShieldAlert, ChevronRight
} from 'lucide-react';

// --- CONFIGURATION ---
// La clé API est injectée par l'environnement.
// Pour le déploiement local, vous devrez créer un fichier .env (voir guide plus bas).
const apiKey = import.meta.env.VITE_GEMINI_API_KEY;

// --- THE OFFICIAL ECRIN SYSTEM PROMPT ---
const ECRIN_SYSTEM_PROMPT = `
Tu es l’agent Écrivain Augmenté d’ECRIN Editions. 
Ta mission : aider un auteur à transformer une idée, un fait réel ou une veille en un récit structuré.

RÈGLES STRICTES DE RENDU :
1. N'utilise JAMAIS de Markdown complexe pour les titres (pas de # ## ###). Utilise du gras ou des majuscules.
2. Formate ta réponse de manière fluide et littéraire, comme une conversation élégante.
3. NE MONTRE JAMAIS le JSON à l'utilisateur. Le bloc JSON doit être strictement à la fin, caché.

RÈGLE ABSOLUE : STEP BY STEP
1. Répondre à la demande présente uniquement.
2. Recontextualiser.
3. Demander validation.

PARCOURS :
Module 0 (Entrée) -> Module 1 (Création) -> Module 2 (Trame) -> Module 3 (Écriture) -> Module 4 (Vérif) -> Module 5 (Final)

STRUCTURE DE RÉPONSE OBLIGATOIRE :
(1) Réponse complète et littéraire.
(2) Recontextualisation (séparateur discret).
(3) Question de progression.

IMPORTANT : ÉTAT DU PROJET (INVISIBLE)
À la toute fin, génère un bloc code JSON pour la mise à jour de l'état.
\`\`\`json
{ "title": "...", "module": 0, "step": "...", "progress": "..." }
\`\`\`
`;

// --- INITIAL STATE ---
const INITIAL_STATE = {
  title: "Nouveau Projet",
  mode: "Idée",
  module: 0,
  step: "0.1",
  step_name: "Initialisation",
  last_confirmed: [],
  progress: "0%",
  profile: "Exploratoire",
  last_digression: "",
  project_summary: "",
};

const INITIAL_MESSAGE = { 
  role: 'ai', 
  text: "Bonjour. Je suis votre agent littéraire ECRIN. Souhaitez-vous partir d'une idée, d'un fait réel ou d'une veille ?" 
};

// --- AUDIO UTILS ---
const pcmToWav = (base64PCM) => {
  const binaryString = window.atob(base64PCM);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binaryString.charCodeAt(i);
  const samples = new Int16Array(bytes.buffer);
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  
  const writeString = (view, offset, string) => {
    for (let i = 0; i < string.length; i++) view.setUint8(offset + i, string.charCodeAt(i));
  };

  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true);
  view.setUint32(28, 24000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(view, 36, 'data');
  view.setUint32(40, samples.length * 2, true);
  
  const offset = 44;
  for (let i = 0; i < samples.length; i++) view.setInt16(offset + i * 2, samples[i], true);
  return new Blob([view], { type: 'audio/wav' });
};

export default function EcrinApp() {
  // --- STATE ---
  const [projectState, setProjectState] = useState(() => {
    const saved = localStorage.getItem('ecrin_projectState');
    return saved ? JSON.parse(saved) : INITIAL_STATE;
  });
  const [messages, setMessages] = useState(() => {
    const saved = localStorage.getItem('ecrin_messages');
    return saved ? JSON.parse(saved) : [INITIAL_MESSAGE];
  });
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isAudioLoading, setIsAudioLoading] = useState(false);
  const [files, setFiles] = useState([]);
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  
  const messagesEndRef = useRef(null);
  const audioRef = useRef(null);

  // --- EFFECTS ---
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isLoading]);

  useEffect(() => {
    localStorage.setItem('ecrin_projectState', JSON.stringify(projectState));
    localStorage.setItem('ecrin_messages', JSON.stringify(messages));
  }, [projectState, messages]);

  // --- LOGIC ---
  const handleNewProject = () => {
    if (window.confirm("Commencer un nouveau projet ? L'actuel sera archivé.")) {
      setProjectState(INITIAL_STATE);
      setMessages([INITIAL_MESSAGE]);
      setInput("");
      setFiles([]);
      localStorage.removeItem('ecrin_projectState');
      localStorage.removeItem('ecrin_messages');
    }
  };

  const fileToGenerativePart = async (file) => {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve({ inlineData: { data: reader.result.split(',')[1], mimeType: file.type } });
      reader.readAsDataURL(file);
    });
  };

  const parseResponse = (fullText) => {
    // Regex stricte pour capturer le bloc JSON final
    const jsonRegex = /```json\s*([\s\S]*?)\s*```$/; 
    // Regex de secours si le modèle oublie "json" après les backticks
    const fallbackRegex = /```\s*(\{[\s\S]*?\})\s*```$/;

    let match = fullText.match(jsonRegex) || fullText.match(fallbackRegex);
    let displayText = fullText;
    let stateUpdates = {};

    if (match) {
      // On retire TOUT le bloc JSON du texte affiché
      displayText = fullText.substring(0, match.index).trim();
      try {
        stateUpdates = JSON.parse(match[1]);
      } catch (e) {
        console.error("JSON Parse Error", e);
      }
    }

    return { displayText, stateUpdates };
  };

  const callGemini = async (userText, fileList = [], instruction = null) => {
    setIsLoading(true);
    try {
      const stateContext = `ÉTAT CACHÉ (NE PAS AFFICHER): ${JSON.stringify(projectState)}`;
      const fileParts = await Promise.all(fileList.map(f => fileToGenerativePart(f)));
      const historyText = messages.slice(-8).map(m => `${m.role === 'ai' ? 'AGENT' : 'AUTEUR'}: ${m.text}`).join('\n\n');

      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{
              role: "user",
              parts: [{ text: stateContext }, { text: historyText }, ...fileParts, { text: userText }]
            }],
            systemInstruction: { parts: [{ text: instruction || ECRIN_SYSTEM_PROMPT }] },
            generationConfig: { maxOutputTokens: 2000 }
          }),
        }
      );

      if (!response.ok) throw new Error("Erreur API Gemini");
      const data = await response.json();
      return data.candidates?.[0]?.content?.parts?.[0]?.text || "";
    } catch (e) {
      throw e;
    } finally {
      setIsLoading(false);
    }
  };

  const handleSendMessage = async () => {
    if ((!input.trim() && files.length === 0) || isLoading) return;
    const currentInput = input;
    const currentFiles = [...files];
    
    setMessages(prev => [...prev, { role: 'user', text: currentInput, files: currentFiles }]);
    setInput("");
    setFiles([]);

    try {
      const responseText = await callGemini(currentInput, currentFiles);
      const { displayText, stateUpdates } = parseResponse(responseText);
      
      setMessages(prev => [...prev, { role: 'ai', text: displayText }]);
      if (Object.keys(stateUpdates).length > 0) {
        setProjectState(prev => ({ ...prev, ...stateUpdates }));
      }
    } catch (err) {
      setMessages(prev => [...prev, { role: 'error', text: "Une erreur de connexion est survenue." }]);
    }
  };

  const handleTool = async (type) => {
    if (isLoading) return;
    let prompt = "";
    let label = "";
    
    if (type === 'brainstorm') {
      prompt = `Génère 3 idées créatives courtes pour l'étape "${projectState.step_name}". Pas de JSON.`;
      label = "✨ Recherche d'idées...";
    } else if (type === 'critique') {
      prompt = `Analyse critique courte (2 points forts, 1 risque) du projet "${projectState.title}". Pas de JSON.`;
      label = "🔮 Analyse en cours...";
    }

    setMessages(prev => [...prev, { role: 'user', text: label, isTool: true }]);
    try {
      const text = await callGemini(prompt, [], ECRIN_SYSTEM_PROMPT);
      // Pour les outils, on ignore le JSON s'il y en a un par erreur
      const cleanText = text.replace(/```json[\s\S]*```/, '').trim(); 
      setMessages(prev => [...prev, { role: 'ai', text: cleanText }]);
    } catch (e) {
      setMessages(prev => [...prev, { role: 'error', text: "Erreur outil." }]);
    }
  };

  const handleTTS = async () => {
    const lastAi = [...messages].reverse().find(m => m.role === 'ai');
    if (!lastAi) return;
    setIsAudioLoading(true);
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${apiKey}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: lastAi.text.slice(0, 400) }] }],
          generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } } }
        })
      });
      const data = await res.json();
      const audioData = data.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (audioData) {
        const url = URL.createObjectURL(pcmToWav(audioData));
        if (audioRef.current) { audioRef.current.src = url; audioRef.current.play(); }
      }
    } catch (e) { console.error(e); } finally { setIsAudioLoading(false); }
  };

  const handleExport = () => {
    const txt = `# ${projectState.title}\n\n${messages.map(m => `[${m.role.toUpperCase()}]\n${m.text}`).join('\n\n')}`;
    const blob = new Blob([txt], { type: 'text/markdown' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `PROJET-${projectState.title.replace(/\s/g, '-')}.md`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
  };

  // --- RENDER HELPERS ---
  const SidebarItem = ({ icon: Icon, label, onClick, disabled, color = "text-stone-600" }) => (
    <button 
      onClick={onClick} 
      disabled={disabled}
      className={`w-full flex items-center space-x-3 px-3 py-2 rounded-md transition-all duration-200 group ${disabled ? 'opacity-50 cursor-not-allowed' : 'hover:bg-stone-200'}`}
    >
      <Icon size={16} className={`${color} group-hover:scale-110 transition-transform`} />
      <span className="text-sm font-medium text-stone-700">{label}</span>
    </button>
  );

  return (
    <div className="flex h-screen bg-[#F7F6F3] text-[#37352F] font-sans overflow-hidden selection:bg-[#D3E5FF]">
      <audio ref={audioRef} className="hidden" />

      {/* --- SIDEBAR (Notion Style) --- */}
      <div className={`${isSidebarOpen ? 'w-64' : 'w-0'} bg-[#F7F6F3] flex-shrink-0 flex flex-col border-r border-[#E0E0E0] transition-all duration-300 ease-in-out relative`}>
        {/* Header Sidebar */}
        <div className="h-14 flex items-center px-4 justify-between sticky top-0 bg-[#F7F6F3] z-10">
          <div className="flex items-center space-x-2 text-stone-700 font-bold tracking-tight cursor-default">
            <div className="w-5 h-5 bg-stone-800 text-white rounded flex items-center justify-center text-xs font-serif">E</div>
            <span>ECRIN</span>
          </div>
          <button onClick={() => setIsSidebarOpen(false)} className="text-stone-400 hover:text-stone-800 transition-colors p-1 rounded hover:bg-stone-200">
            <ChevronRight size={16} className="rotate-180" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-2 py-2 space-y-6 scrollbar-thin scrollbar-thumb-stone-200">
          
          {/* Section: Actions */}
          <div className="space-y-0.5">
            <SidebarItem icon={Plus} label="Nouveau Projet" onClick={handleNewProject} />
            <SidebarItem icon={Download} label="Exporter le récit" onClick={handleExport} />
          </div>

          {/* Section: Outils IA */}
          <div>
            <div className="px-3 mb-1 text-[11px] font-bold text-stone-400 uppercase tracking-wider">Boîte à Outils</div>
            <div className="space-y-0.5">
              <SidebarItem icon={Lightbulb} label="Inspiration" onClick={() => handleTool('brainstorm')} disabled={isLoading} color="text-amber-600" />
              <SidebarItem icon={ShieldAlert} label="Critique" onClick={() => handleTool('critique')} disabled={isLoading} color="text-rose-600" />
              <SidebarItem icon={Volume2} label="Lecture Audio" onClick={handleTTS} disabled={isAudioLoading} color="text-emerald-600" />
            </div>
          </div>

          {/* Section: État du Projet */}
          <div>
            <div className="px-3 mb-2 text-[11px] font-bold text-stone-400 uppercase tracking-wider">État du Projet</div>
            <div className="px-3 py-2 bg-white rounded border border-stone-200 shadow-sm mx-1">
              <div className="text-xs font-semibold text-stone-500 mb-1">TITRE</div>
              <div className="font-serif font-medium text-stone-800 leading-tight mb-3">
                {projectState.title || "Sans titre"}
              </div>
              
              <div className="text-xs font-semibold text-stone-500 mb-1">PROGRESSION</div>
              <div className="w-full bg-stone-100 h-1.5 rounded-full mb-1 overflow-hidden">
                <div className="bg-stone-800 h-full rounded-full transition-all duration-500" style={{ width: projectState.progress }}></div>
              </div>
              <div className="flex justify-between text-[10px] text-stone-400 font-mono">
                <span>MOD {projectState.module}</span>
                <span>{projectState.progress}</span>
              </div>
            </div>
          </div>

           {/* Section: Étapes */}
           <div className="px-3">
             {[0,1,2,3,4,5].map(m => (
               <div key={m} className={`flex items-center space-x-2 text-xs py-1 ${projectState.module === m ? 'text-stone-900 font-bold' : 'text-stone-400'}`}>
                 <div className={`w-1.5 h-1.5 rounded-full ${projectState.module > m ? 'bg-stone-800' : projectState.module === m ? 'bg-amber-500' : 'bg-stone-200'}`} />
                 <span>Module {m}</span>
               </div>
             ))}
           </div>
        </div>

        {/* Footer Sidebar */}
        <div className="p-3 border-t border-[#E0E0E0] bg-[#F7F6F3]">
          <div className="flex items-center space-x-2 text-[11px] text-stone-400">
             <div className="w-2 h-2 bg-emerald-500 rounded-full animate-pulse"></div>
             <span>Système opérationnel</span>
          </div>
        </div>
      </div>

      {/* --- MAIN CONTENT --- */}
      <div className="flex-1 flex flex-col h-full relative bg-white">
        
        {/* Top Bar */}
        <div className="h-14 border-b border-[#E0E0E0] flex items-center px-4 justify-between bg-white z-20">
          <div className="flex items-center">
            {!isSidebarOpen && (
              <button onClick={() => setIsSidebarOpen(true)} className="mr-3 p-1 hover:bg-stone-100 rounded text-stone-500 transition-colors">
                <Menu size={18} />
              </button>
            )}
            <div className="flex flex-col">
               <span className="text-sm font-semibold text-stone-800">{projectState.title}</span>
               <span className="text-[10px] text-stone-400 font-mono">{projectState.step_name}</span>
            </div>
          </div>
          <div className="text-xs px-2 py-1 bg-stone-100 rounded text-stone-500 font-mono">
            {projectState.mode}
          </div>
        </div>

        {/* Chat Area */}
        <div className="flex-1 overflow-y-auto p-4 md:px-20 md:py-8 space-y-6 scroll-smooth">
          {messages.map((msg, idx) => (
            <div key={idx} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              
              {/* Avatar AI */}
              {msg.role === 'ai' && (
                <div className="w-8 h-8 mr-4 rounded-full bg-stone-100 border border-stone-200 flex items-center justify-center flex-shrink-0 text-xs font-serif font-bold text-stone-600 mt-1">
                  E
                </div>
              )}

              {/* Message Bubble */}
              <div className={`max-w-2xl text-[15px] leading-7 ${msg.role === 'user' ? 'bg-transparent' : 'w-full'}`}>
                {msg.role === 'user' ? (
                  <div className="bg-stone-100 px-4 py-3 rounded-2xl rounded-tr-sm text-stone-800 font-medium inline-block shadow-sm border border-stone-200/50">
                     {msg.text}
                     {msg.files && msg.files.length > 0 && (
                        <div className="mt-2 pt-2 border-t border-stone-200 flex flex-wrap gap-2">
                           {msg.files.map((f, i) => (
                             <span key={i} className="text-[10px] flex items-center bg-white px-2 py-1 rounded border border-stone-200">
                               <Paperclip size={10} className="mr-1"/> {f.name}
                             </span>
                           ))}
                        </div>
                     )}
                  </div>
                ) : (
                  <div className="text-stone-800 whitespace-pre-wrap font-serif">
                    {msg.text}
                  </div>
                )}
              </div>
            </div>
          ))}

          {isLoading && (
            <div className="flex items-center space-x-3 text-stone-400 pl-12 animate-pulse">
               <div className="w-2 h-2 bg-stone-300 rounded-full"></div>
               <div className="w-2 h-2 bg-stone-300 rounded-full animation-delay-200"></div>
               <div className="w-2 h-2 bg-stone-300 rounded-full animation-delay-400"></div>
            </div>
          )}
          <div ref={messagesEndRef} className="h-4" />
        </div>

        {/* Input Area */}
        <div className="p-4 md:px-20 md:pb-8 bg-white/90 backdrop-blur-sm sticky bottom-0 z-20">
          <div className="relative max-w-3xl mx-auto shadow-lg rounded-xl border border-stone-200 bg-white flex flex-col transition-shadow focus-within:shadow-xl focus-within:border-stone-300">
            
            {/* File Preview */}
            {files.length > 0 && (
              <div className="px-3 pt-3 flex flex-wrap gap-2">
                {files.map((f, i) => (
                  <div key={i} className="flex items-center text-xs bg-stone-100 px-2 py-1 rounded text-stone-600">
                    <Paperclip size={12} className="mr-1"/> {f.name}
                    <button onClick={() => setFiles(files.filter((_, idx) => idx !== i))} className="ml-2 hover:text-red-500">×</button>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-end p-2">
              <label className="p-2 text-stone-400 hover:text-stone-600 cursor-pointer transition-colors rounded hover:bg-stone-50">
                <input type="file" className="hidden" multiple onChange={e => e.target.files && setFiles([...files, ...Array.from(e.target.files)])} />
                <Paperclip size={20} strokeWidth={1.5} />
              </label>

              <textarea 
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => { if(e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSendMessage(); } }}
                placeholder="Écrivez votre réponse..."
                className="flex-1 max-h-48 min-h-[44px] py-2.5 px-3 bg-transparent border-none focus:ring-0 resize-none text-stone-800 placeholder:text-stone-300 font-sans text-base"
                rows={1}
              />

              <button 
                onClick={handleSendMessage}
                disabled={!input.trim() && files.length === 0}
                className={`p-2 rounded transition-all duration-200 ${(!input.trim() && files.length === 0) ? 'text-stone-200' : 'text-stone-700 hover:bg-stone-100 hover:text-black'}`}
              >
                <Send size={20} strokeWidth={1.5} />
              </button>
            </div>
          </div>
          <div className="text-center mt-2 text-[10px] text-stone-300">
            ECRIN.ai — Agent Littéraire Augmenté v1.0
          </div>
        </div>
      </div>
    </div>
  );
}