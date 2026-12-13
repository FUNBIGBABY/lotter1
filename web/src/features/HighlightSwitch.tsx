type Props = { value: boolean; onChange: () => void }

export function HighlightSwitch({ value, onChange }: Props) {
  return <button type="button" role="switch" aria-checked={value} className="link-switch" onClick={onChange}>
    <span className="switch-track" />同号高亮
  </button>
}
