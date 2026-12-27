/**
 * noticeStrings — localized deterministic UI notices emitted directly by the
 * harness (outside model generation) so system bubbles match the user's reply
 * language instead of always speaking Arabic.
 */
type NoticeKey =
  | 'pendingWrites'
  | 'stopped'
  | 'maxIterationsBatch'
  | 'maxIterationsPlain'
  | 'budgetWarn'
  | 'budgetExceeded'
  | 'providerRetry'
  | 'truncatedReply'
  | 'fabricationFailure';

type LocalizedLang = 'ar' | 'en' | 'fr' | 'es';

function loc(lang: string | undefined): LocalizedLang {
  if (!lang || lang === 'ar') return 'ar';
  if (lang === 'en' || lang === 'fr' || lang === 'es') return lang;
  return 'en'; // Other detected languages (de/it/pt/tr…) get concise English system notices.
}

const TEXTS: Record<LocalizedLang, Record<NoticeKey, string>> = {
  ar: {
    pendingWrites: 'توجد عمليات بانتظار تأكيدك — وافق أو ارفض بطاقات التأكيد أعلاه قبل إرسال رسالة جديدة.',
    stopped: '⏹️ أوقفت التنفيذ بطلبك. ما نُفِّذ فعلاً يظهر في النتائج وبطاقات الأدوات فقط.',
    maxIterationsBatch: '⏳ توقفت خطوات الرد بعد الحد الأقصى، لكن الدفعة ما زالت تعمل خلفياً وستكتمل تلقائياً — تقدمها يظهر على بطاقة الدفعة، ولا شيء مفقود.',
    maxIterationsPlain: '⏳ توقفت خطوات الرد بعد الحد الأقصى لخطوات التنفيذ. ما نُفِّذ فعلاً محفوظ في النتائج أعلاه — قل "تابع" لإكمال بقية الطلب.',
    budgetWarn: '⚠️ اقتربت هذه الجلسة من ميزانية الرموز (80%) — أكمل طلبك الحالي ثم ابدأ جلسة جديدة عند الحاجة.',
    budgetExceeded: '⏹️ تجاوزت هذه الجلسة ميزانية الرموز المحددة — توقفت قبل طلب جديد. ما نُفِّذ فعلاً محفوظ؛ ابدأ جلسة جديدة للمتابعة.',
    providerRetry: '⏳ ازدحام مؤقت لدى المزوّد — إعادة محاولة واحدة بعد 15 ثانية… (حالة الدفعة إن وُجدت محفوظة)',
    truncatedReply: '\n\n⚠️ نُشر هذا الرد مقطوعاً عند سقف إنتاج النموذج (لم يكتمل) — اطلب «أكمل» لمتابعته، أو اطلب تقسيم الردود الطويلة إلى أجزاء.',
    fabricationFailure: 'تعذّر تنفيذ العملية: أجاب المساعد دون استدعاء أدوات فعلية. لم يُسجَّل أي شيء. أعِد صياغة الطلب أو نفّذ العملية من الشاشات مباشرة.',
  },
  en: {
    pendingWrites: 'You have operations waiting for confirmation — please approve or reject the confirmation card(s) above before sending a new message.',
    stopped: '⏹️ Stopped as requested. Only the results and tool cards above show what actually ran.',
    maxIterationsBatch: '⏳ Reply steps reached their limit, but the batch is still running in the background and will finish automatically — track it on the batch card. Nothing was lost.',
    maxIterationsPlain: '⏳ Reply steps reached the maximum number of steps. What already ran is saved above — say "continue" to finish the rest.',
    budgetWarn: '⚠️ This session has used 80% of its token budget — finish your current request, then start a new session if needed.',
    budgetExceeded: '⏹️ This session reached its token budget and stopped before a new model call. Completed work is saved above — start a new session to continue.',
    providerRetry: '⏳ Temporary provider congestion — retrying once after 15 seconds… (any batch progress is saved)',
    truncatedReply: '\n\n⚠️ This reply was cut off at the model output limit (incomplete) — ask me to "continue", or ask for shorter parts.',
    fabricationFailure: 'Could not complete the operation: the assistant replied without calling the required tools, so nothing was recorded. Please rephrase the request or run it from the relevant screen.',
  },
  fr: {
    pendingWrites: 'Des opérations attendent votre confirmation — veuillez approuver ou refuser la ou les cartes ci-dessus avant d\'envoyer un nouveau message.',
    stopped: '⏹️ Exécution arrêtée comme demandé. Seuls les résultats et cartes d\'outils affichés correspondent à ce qui a réellement été exécuté.',
    maxIterationsBatch: '⏳ Les étapes de réponse ont atteint leur limite, mais le lot continue en arrière-plan et se terminera automatiquement — suivez la carte du lot. Aucune donnée n\'est perdue.',
    maxIterationsPlain: '⏳ Les étapes de réponse ont atteint le nombre maximal d\'étapes. Ce qui a déjà été exécuté est conservé ci-dessus — dites « continuer » pour terminer.',
    budgetWarn: '⚠️ Cette session a utilisé 80 % de son budget de jetons — terminez votre demande actuelle puis ouvrez une nouvelle session si nécessaire.',
    budgetExceeded: '⏹️ Cette session a atteint son budget de jetons et s\'est arrêtée avant un nouvel appel. Le travail terminé est conservé — ouvrez une nouvelle session pour continuer.',
    providerRetry: '⏳ Congestion temporaire du fournisseur — une nouvelle tentative dans 15 secondes… (la progression des lots est conservée)',
    truncatedReply: '\n\n⚠️ Cette réponse a été tronquée à la limite de sortie du modèle (incomplète) — demandez « continuer » ou un découpage en parties plus courtes.',
    fabricationFailure: 'Opération non aboutie : l\'assistant a répondu sans appeler les outils requis, donc rien n\'a été enregistré. Reformulez la demande ou passez par l\'écran correspondant.',
  },
  es: {
    pendingWrites: 'Hay operaciones pendientes de tu confirmación — aprueba o rechaza las tarjetas anteriores antes de enviar un mensaje nuevo.',
    stopped: '⏹️ Ejecución detenida como pediste. Solo los resultados y tarjetas mostrados reflejan lo que realmente se ejecutó.',
    maxIterationsBatch: '⏳ Los pasos de respuesta alcanzaron su límite, pero el lote sigue ejecutándose en segundo plano y terminará automáticamente — sigue su tarjeta. No se perdió nada.',
    maxIterationsPlain: '⏳ Los pasos de respuesta alcanzaron el máximo permitido. Lo que ya se ejecutó está guardado arriba — di «continuar» para terminar el resto.',
    budgetWarn: '⚠️ Esta sesión ha usado el 80 % de su presupuesto de tokens — termina tu solicitud actual y abre una sesión nueva si hace falta.',
    budgetExceeded: '⏹️ Esta sesión alcanzó su presupuesto de tokens y se detuvo antes de una nueva llamada. El trabajo completado está guardado — abre una sesión nueva para continuar.',
    providerRetry: '⏳ Congestión temporal del proveedor — reintentando una vez tras 15 segundos… (el progreso del lote está guardado)',
    truncatedReply: '\n\n⚠️ Esta respuesta se cortó en el límite de salida del modelo (incompleta) — pide «continuar» o que la divida en partes más cortas.',
    fabricationFailure: 'No se pudo completar la operación: el asistente respondió sin llamar a las herramientas necesarias, por lo que no se registró nada. Reformula la solicitud o hazla desde la pantalla correspondiente.',
  },
};

export function getNotice(key: NoticeKey, lang?: string): string {
  return TEXTS[loc(lang)][key];
}
