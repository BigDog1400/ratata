import logo from '../mark.svg'

export function Brand({ compact = false }: { readonly compact?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2" translate="no">
      <img src={logo} width={30} height={30} alt={compact ? 'Ratata' : ''} />
      {!compact && <span className="text-[21px] font-bold tracking-[-0.045em]">Ratata</span>}
    </span>
  )
}
