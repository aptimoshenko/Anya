import '@fontsource/jetbrains-mono/400.css';
import '../ui/style.css';
import {boot} from '../ui/boot';
import {WorkerSource} from './source';

/**
 * Commercial web line: zero backend, static hosting. The page taps the audio
 * of a tab the user picks (any streaming service, DRM included) and dances
 * to it. A user gesture is required to start capture, hence the overlay.
 */
const source = new WorkerSource();
boot(source);

const overlay = document.createElement('div');
overlay.className = 'start-overlay';
overlay.innerHTML = `
  <div class="start-card">
    <h1>ANYA</h1>
    <p>Она танцует под то, что играет во вкладке с музыкой.<br/>
       Выбери вкладку плеера и включи «Share tab audio».</p>
    <button id="start">Начать</button>
    <p class="hint">Звук не записывается и никуда не отправляется — анализ идёт локально.</p>
  </div>
`;
document.body.appendChild(overlay);

const button = overlay.querySelector('#start') as HTMLButtonElement;
button.addEventListener('click', async () => {
  button.disabled = true;
  button.textContent = 'Выбери вкладку…';
  try {
    await source.begin();
    overlay.remove();
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Начать';
    const hint = overlay.querySelector('.hint') as HTMLParagraphElement;
    hint.textContent = (error as Error).message;
  }
});
