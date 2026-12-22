import { installBackground } from './controller.js';
import { installDevReload } from './dev-reload.js';

installBackground(chrome);
installDevReload();
