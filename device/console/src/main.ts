import './style.css';
import { start } from './app';
import { MoltyStage } from './stage/stage';

const app = document.getElementById('app')!;
if (new URLSearchParams(location.search).get('androidStage') === '1') {
  document.body.style.cssText = 'margin:0;padding:0;background:#0d1110;overflow:hidden';
  app.style.padding = '0';
  const stage = new MoltyStage(Math.min(innerWidth, innerHeight));
  stage.el.style.cssText += ';display:block;border-radius:50%;margin:auto';
  app.append(stage.el);
  addEventListener('resize', () => stage.setSize(Math.min(innerWidth, innerHeight)));
} else {
  start(app);
}
