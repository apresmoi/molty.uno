import './style.css';
import { start } from './app';
import { MoltyStage, type StageMood } from './stage/stage';

const app = document.getElementById('app')!;
if (new URLSearchParams(location.search).get('androidStage') === '1') {
  document.documentElement.style.cssText = 'width:100%;height:100%;margin:0;padding:0;background:#000;overflow:hidden';
  document.body.style.cssText = 'width:100%;height:100%;margin:0;padding:0;background:#000;overflow:hidden';
  app.style.cssText = 'width:100%;height:100%;max-width:none;margin:0;padding:0;display:grid;place-items:center;overflow:hidden;background:#000';
  const stage = new MoltyStage(0);
  stage.el.style.cssText = 'display:block;width:100%;height:100%;border-radius:50%;touch-action:none;background:#000';
  app.append(stage.el);
  (window as unknown as { __moltyStage?: { setMood: (m: StageMood, level?: number) => void; blob: () => void; word: (w: string) => void } }).__moltyStage = {
    setMood: (m, level = 0) => stage.setMood(m, level),
    blob: () => stage.blob(),
    word: (w) => stage.word(w),
  };
} else {
  start(app);
}
