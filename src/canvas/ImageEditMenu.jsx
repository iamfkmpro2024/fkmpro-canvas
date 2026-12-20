// AI edit actions on an image node (inspired by image editors): each action creates a NEW linked node
// (image edit, or a video node for « Photo parlante ») with the image as @Image1 reference and a ready prompt.
// Nothing is generated automatically: the user checks the prompt and clicks « Générer ».
import { Move3d, Sun, Mic, Eraser, ZoomIn, Layers, PenTool, Scan, ImagePlus, PenLine, Wand2, Zap } from 'lucide-react';
import { Popover } from '../ui.jsx';
import { pickModel, defaultParams, estimate } from '../util.js';

export const IMAGE_ACTIONS = [
  { id: 'angle', label: 'Changer l’angle', title: 'Changer l’angle', icon: Move3d, kind: 'image', ratio: 'same',
    hint: 'Autre point de vue, même sujet',
    prompt: 'Change the camera angle of @Image1: show the same subject and scene from a different viewpoint (three-quarter angle, slightly higher camera). Keep the exact same subject identity, proportions, colors and details. Photorealistic, coherent lighting and perspective, no text, no watermark.' },
  { id: 'relight', label: 'Re-éclairage', title: 'Re-éclairage', icon: Sun, kind: 'image', ratio: 'same',
    hint: 'Nouvelle lumière, même scène',
    prompt: 'Relight @Image1 with a new professional lighting setup: soft cinematic key light, gentle rim light, natural shadows and realistic highlights. Keep the exact same subject, pose, background, colors and composition. Photorealistic, no text, no watermark.' },
  { id: 'talking', label: 'Photo parlante', title: 'Photo parlante', icon: Mic, kind: 'video', ratio: 'same',
    hint: 'Vidéo : la personne parle et bouge',
    prompt: 'Make the person in @Image1 talk naturally to the camera: realistic lip sync, subtle head movements, blinking and expressive eyes. Keep the exact same identity, clothing, background and framing. Natural ambient sound, photorealistic video, no text, no watermark.' },
  { id: 'remove-bg', label: 'Supprimer l’arrière-plan', title: 'Arrière-plan supprimé', icon: Eraser, kind: 'image', ratio: 'same',
    hint: 'Fond uni blanc, sujet conservé',
    prompt: 'Remove the background of @Image1: isolate the main subject with clean precise edges (hair and fine details preserved) and place it on a plain solid white studio background with a soft natural shadow. Keep the subject identical: same face, body, clothing, colors and textures. Photorealistic, no text, no watermark.' },
  { id: 'upscale', label: 'Améliorer la résolution', title: 'Upscale', icon: ZoomIn, kind: 'image', ratio: 'same', resolution: 'max',
    hint: 'Plus net, plus détaillé (résolution max)',
    prompt: 'Upscale and enhance @Image1 to ultra high resolution: recover crisp fine details, clean textures, sharp edges, natural skin and material details, remove noise and compression artifacts. Keep the exact same composition, subject, colors and lighting. Photorealistic, 4K quality, no text, no watermark.' },
  { id: 'depth', label: 'Carte de profondeur', title: 'Carte de profondeur', icon: Layers, kind: 'image', ratio: 'same',
    hint: 'Niveaux de gris : proche = blanc, loin = noir',
    prompt: 'Create a clean grayscale depth map of @Image1: nearest areas in bright white, midground in gray, far background in dark gray or black, smooth continuous gradients, precise object contours, no colors, no text, no watermark. Preserve the exact shapes and composition of @Image1.' },
  { id: 'lineart', label: 'Line art', title: 'Line art', icon: PenTool, kind: 'image', ratio: 'same',
    hint: 'Contours noirs sur fond blanc',
    prompt: 'Convert @Image1 into clean black-and-white line art: crisp continuous ink outlines on a white background, no shading, no fills, high contrast, preserving the exact composition, proportions and details of @Image1. Professional illustration, no text, no watermark.' },
  { id: 'segment', label: 'Masque de segmentation', title: 'Masque de segmentation', icon: Scan, kind: 'image', ratio: 'same',
    hint: 'Sujet en blanc, fond en noir',
    prompt: 'Create a clean binary segmentation mask of the main subject in @Image1: the main subject in pure white, everything else in pure black, crisp clean edges, no shading, no gradients, no text, no watermark. Output only the mask.' },
  { id: 'expand', label: 'Étendre l’image', title: 'Étendre l’image', icon: ImagePlus, kind: 'image', ratio: '16:9',
    hint: 'Élargit la scène au format 16:9',
    prompt: 'Outpaint and expand @Image1 to a wider 16:9 composition: keep the original subject and central content exactly identical and unchanged, and naturally extend the background, floor, sky and surroundings to the left and right. Seamless perspective, coherent lighting and textures, photorealistic, no text, no watermark.' },
  { id: 'custom', label: 'Autre modification…', title: 'Modification', icon: PenLine, kind: 'image', ratio: 'same', custom: true,
    hint: 'Écris ta propre consigne',
    prompt: 'Modifie @Image1 : ' },
];

// Estimated cost of one action with the current default model of its kind (shown as a small badge).
function actionCost(action, catalog, settings) {
  const kind = action.kind === 'video' ? 'video' : 'image';
  const model = pickModel(catalog, kind, null, settings?.defaults);
  if (!model) return '';
  if (model.provider === 'demo') return 'gratuit';
  const params = defaultParams(kind, model, {});
  if (kind === 'image' && action.resolution === 'max') {
    const nums = (model.caps?.resolutions || []).filter((r) => /^\d+K$/i.test(r)).sort((a, b) => parseInt(b) - parseInt(a));
    if (nums[0]) params.resolution = nums[0];
  }
  const est = estimate(model, params);
  if (!est || est.amount == null || est.label === 'au token' || est.label === 'prix inconnu') return '';
  return est.label;
}

export default function ImageEditMenu({ open, point, node, catalog, settings, onClose, onAction }) {
  return (
    <Popover open={open} onClose={onClose} point={point} placement="bottom" offset={6} className="img-edit-menu">
      <div className="iem-head">
        <Wand2 size={15} />
        <div><b>Modifier l’image</b>{node?.data?.title && <span>{node.data.title}</span>}</div>
      </div>
      <div className="iem-list">
        {IMAGE_ACTIONS.map((a, i) => {
          const Icon = a.icon; const cost = actionCost(a, catalog, settings);
          return (
            <span key={a.id} className="iem-row">
              {a.custom && <div className="iem-sep" />}
              <button type="button" className="iem-item" onClick={() => { onClose?.(); onAction?.(a); }}>
                <span className="iem-ico"><Icon size={16} /></span>
                <span className="iem-text"><b>{a.label}{a.kind === 'video' && <i className="iem-video">vidéo</i>}</b>{a.hint && <i>{a.hint}</i>}</span>
                {cost && <span className="iem-cost"><Zap size={11} />{cost}</span>}
              </button>
            </span>
          );
        })}
      </div>
      <div className="iem-foot">Chaque action crée un nouveau nœud relié à cette image. Rien n’est généré sans ton accord.</div>
    </Popover>
  );
}
