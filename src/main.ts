import './styles.css';
import { TankBattleApp } from './ui/app.ts';

const root = document.getElementById('app');
if (!root) throw new Error('Missing #app mount root');

new TankBattleApp(root);
